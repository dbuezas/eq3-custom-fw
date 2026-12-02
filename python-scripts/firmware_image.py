#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["pycryptodome>=3.20"]
# ///
#
# To the extent possible under law, the author(s) have dedicated all copyright and
# related and neighboring rights to this software to the public domain worldwide
# under the Creative Commons CC0 1.0 Universal Public Domain Dedication. See
# <https://creativecommons.org/publicdomain/zero/1.0/>.
# SPDX-License-Identifier: CC0-1.0
"""Check a thermostat-chip image, turn it into a flash image, or patch it.

    python3 firmware_image.py verify  stm8-*.enc                   # is each image intact?
    python3 firmware_image.py info    stm8-1.48.enc                # what it writes where, room for patches
    python3 firmware_image.py flatten stm8-1.48.enc flash.bin      # 32 KiB flash image, base 0x8000
    python3 firmware_image.py patch   stm8-1.48.enc out.enc 0xdc22:cdab1d:cdff80 -f more.patch
    python3 firmware_image.py selftest ../webapp/public/firmware  # every image, and every rule against broken streams

Every command takes an ``.enc`` file or a stream decrypted with firmware_crypto.py. FIRMWARE.md describes the
format; in short, a decrypted image is a stream of operations for the thermostat's bootloader, cut into 144-byte
frames. Each frame starts with 98 fe 87 39 and ends with 30, and anything after the 30 is ignored. The operations,
as the bootloader of 1.48 carries them out:

    32 <address: 4> <length: 2> <data>   copy data into the bootloader's 128-byte block buffer, at address & 0x7f
    33 <address: 4>                      program the block buffer into the flash block at address
    31 <address: 4> <count: 2>           program count blocks from address on with 0xff
    34                                   end of image: the bootloader reports success and restarts

Numbers are big-endian. The image owns flash 0x9100-0xffff: its vector table at 0x9100, the application after it,
and at 0xfffe a CRC-16/CMS over 0x9100-0xfffd that the bootloader checks before it starts the application. Flash
below 0x9100 is the bootloader's and is not in any image.

Images are checked against what the bootloader does: an image that it would carry out differently from what the
operations suggest (a write that overruns the block buffer, a block programmed outside the image's flash, writes
for one block programmed into another) is refused.

``patch`` changes data bytes in place, so the frames stay exactly as shipped and only the patched bytes and the
image CRC change. Each patch names the bytes it expects (``ADDRESS:OLD:NEW``, hex), so a patch made for one
version refuses to land on another; ``-f`` reads them from a file, one ``ADDRESS OLD NEW`` per line, ``#`` starts
a comment. New code goes into a run of 0xff that the image writes (``info`` lists them).
"""

from __future__ import annotations

import argparse
import hashlib
import io
import sys
from collections.abc import Iterable
from dataclasses import dataclass
from enum import Enum
from pathlib import Path

import firmware_crypto as fc

FRAME = fc.FRAME
MAGIC = fc.MAGIC
END_OF_FRAME = 0x30
BLOCK = 128
BASE, SIZE = 0x8000, 0x8000  # flash
BOOTLOADER = range(0x8000, 0x9100)  # the bootloader and its vector table; never in an image
IMAGE = range(0x9100, 0x10000)  # what an image may write
VECTORS = range(0x9100, 0x9180)  # the image's vector table
CRC_AT = 0xFFFE


class FormatError(ValueError):
    """The stream is not an image, or the bootloader would not carry it out as written."""


class OpKind(Enum):
    """Operation codes of the decrypted stream."""

    WRITE = 0x32
    PROGRAM = 0x33
    FILL = 0x31
    END = 0x34


@dataclass(frozen=True, slots=True)
class Op:
    """One bootloader operation, with the frame it is in and where its data sits in the stream."""

    kind: OpKind
    addr: int = 0
    data: bytes = b""
    count: int = 0  # blocks, for FILL
    frame: int = 0
    offset: int = 0  # stream offset of ``data``

    @staticmethod
    def _take(f: io.BytesIO, n: int, what: str) -> bytes:
        """Read exactly ``n`` bytes or fail."""
        b = f.read(n)
        if len(b) != n:
            raise FormatError(f"{what} is cut off by the end of the frame")
        return b

    @classmethod
    def read(cls, f: io.BytesIO, frame: int, frame_offset: int) -> Op | None:
        """Read the next operation of a frame; None at the end-of-frame marker."""
        code = cls._take(f, 1, "an operation")[0]
        if code == END_OF_FRAME:
            return None
        try:
            kind = OpKind(code)
        except ValueError:
            raise FormatError(f"frame {frame}: unknown operation {code:#04x} at byte {f.tell() - 1}") from None
        if kind is OpKind.END:
            return cls(kind, frame=frame)
        addr = int.from_bytes(cls._take(f, 4, f"frame {frame}: an address"), "big")
        if kind is OpKind.PROGRAM:
            return cls(kind, addr, frame=frame)
        n = int.from_bytes(cls._take(f, 2, f"frame {frame}: a length"), "big")
        if kind is OpKind.FILL:
            return cls(kind, addr, count=n, frame=frame)
        offset = frame_offset + f.tell()
        return cls(kind, addr, cls._take(f, n, f"frame {frame}: write data"), frame=frame, offset=offset)

    def encode(self) -> bytes:
        """The operation as it appears in a stream (the inverse of ``read``)."""
        out = bytes([self.kind.value])
        if self.kind is not OpKind.END:
            out += self.addr.to_bytes(4, "big")
        if self.kind is OpKind.WRITE:
            out += len(self.data).to_bytes(2, "big") + self.data
        elif self.kind is OpKind.FILL:
            out += self.count.to_bytes(2, "big")
        return out


class Ranges(list[tuple[int, int]]):
    """Inclusive (first, last) address ranges."""

    @classmethod
    def from_addresses(cls, addrs: Iterable[int]) -> Ranges:
        """Collapse an ascending sequence of addresses into ranges."""
        out = cls()
        for a in addrs:
            if out and out[-1][1] == a - 1:
                out[-1] = (out[-1][0], a)
            else:
                out.append((a, a))
        return out

    def __str__(self) -> str:
        return "  ".join(f"{a:#06x}-{b:#06x}" for a, b in self) or "-"


@dataclass(frozen=True, slots=True)
class Patch:
    """Replace ``old`` with ``new`` at flash address ``addr``; ``origin`` says where the patch came from."""

    addr: int
    old: bytes
    new: bytes
    origin: str

    @classmethod
    def parse(cls, spec: str, origin: str = "argument") -> Patch:
        """Parse ``ADDRESS:OLD:NEW`` (hex)."""
        parts = spec.split(":")
        if len(parts) != 3:
            raise ValueError(f"{origin}: expected ADDRESS:OLD:NEW, got {spec!r}")
        p = cls(int(parts[0], 16), bytes.fromhex(parts[1]), bytes.fromhex(parts[2]), origin)
        if len(p.old) != len(p.new) or not p.old:
            raise ValueError(f"{origin}: OLD and NEW must have the same, non-zero length")
        return p

    @classmethod
    def from_file(cls, path: str) -> list[Patch]:
        """Read patches from a file: one ``ADDRESS OLD NEW`` per line, ``#`` starts a comment."""
        out = []
        for n, line in enumerate(Path(path).read_text().splitlines(), 1):
            line = line.split("#", 1)[0].strip()
            if line:
                out.append(cls.parse(":".join(line.split()), f"{path}:{n}"))
        return out

    @property
    def span(self) -> range:
        """The flash addresses the patch covers."""
        return range(self.addr, self.addr + len(self.old))


@dataclass(slots=True)
class Image:
    """A decrypted image: its operation stream, and the flash the bootloader makes of it."""

    name: str
    stream: bytes
    ops: list[Op]
    flash: bytearray  # 32 KiB from BASE; 0xff where the image puts nothing
    sources: list[int | None]  # per flash address: the stream offset its byte comes from, if a write supplies it

    @classmethod
    def from_stream(cls, stream: bytes, name: str = "") -> Image:
        """Parse a decrypted stream and run it the way the bootloader does."""
        ops = cls._parse(stream)
        flash, sources = cls._run(ops)
        return cls(name, stream, ops, flash, sources)

    @classmethod
    def load(cls, path: str) -> Image:
        """Read an ``.enc`` file (decrypting it) or an already decrypted stream."""
        data = Path(path).read_bytes()
        try:
            enc = fc.EncFile.from_text(data.decode("ascii"))
        except (UnicodeDecodeError, ValueError):  # not hex text: an already decrypted stream
            stream = data
        else:
            if bad := enc.bad_frames:
                raise FormatError(f"{len(bad)} frame(s) fail their CRC, first: {bad[:5]}")
            stream = enc.decrypt()
        return cls.from_stream(stream, Path(path).name)

    @staticmethod
    def _parse(stream: bytes) -> list[Op]:
        """Split a stream into operations, frame by frame."""
        ops: list[Op] = []
        frames = range(0, len(stream), FRAME)
        for n, start in enumerate(frames):
            if ops and ops[-1].kind is OpKind.END:
                raise FormatError(f"frame {n} follows the end of the image")
            f = io.BytesIO(stream[start : start + FRAME])
            if f.read(4) != MAGIC:
                raise FormatError(f"frame {n} does not start with {MAGIC.hex(' ')} (wrong key, or not an image)")
            while (op := Op.read(f, n, start)) is not None:
                ops.append(op)
                if op.kind is OpKind.END:
                    break
        if not ops or ops[-1].kind is not OpKind.END:
            raise FormatError("the image has no end-of-image operation")
        return ops

    @staticmethod
    def _run(ops: list[Op]) -> tuple[bytearray, list[int | None]]:
        """Carry out the operations as the bootloader does, and refuse what it would do differently."""
        flash = bytearray(b"\xff" * SIZE)
        sources: list[int | None] = [None] * SIZE
        buf = bytearray(BLOCK)  # the bootloader's block buffer
        buf_src: list[int | None] = [None] * BLOCK  # where each of its bytes came from in the stream
        pending: int | None = None  # block that the writes since the last PROGRAM are meant for

        def inside(addr: int, n: int, what: str, frame: int) -> None:
            if addr % BLOCK or addr not in IMAGE or addr + n - 1 not in IMAGE:
                raise FormatError(
                    f"frame {frame}: {what} {addr:#x}+{n} is not whole blocks inside {IMAGE.start:#x}-{IMAGE.stop - 1:#x}"
                )

        for op in ops:
            match op.kind:
                case OpKind.WRITE:
                    at, block = op.addr % BLOCK, op.addr - op.addr % BLOCK
                    if at + len(op.data) > BLOCK:
                        raise FormatError(f"frame {op.frame}: write {op.addr:#x}+{len(op.data)} runs past its block")
                    if pending is not None and block != pending:
                        raise FormatError(
                            f"frame {op.frame}: write to {op.addr:#x} before block {pending:#x} is programmed"
                        )
                    pending = block
                    buf[at : at + len(op.data)] = op.data
                    buf_src[at : at + len(op.data)] = range(op.offset, op.offset + len(op.data))
                case OpKind.PROGRAM:
                    inside(op.addr, BLOCK, "program", op.frame)
                    if pending is not None and op.addr != pending:
                        raise FormatError(f"frame {op.frame}: writes for {pending:#x} programmed into {op.addr:#x}")
                    if None in buf_src:
                        raise FormatError(
                            f"frame {op.frame}: block {op.addr:#x} programmed with bytes no write supplied"
                        )
                    i = op.addr - BASE
                    flash[i : i + BLOCK] = buf
                    sources[i : i + BLOCK] = buf_src
                    pending = None
                case OpKind.FILL:
                    inside(op.addr, op.count * BLOCK, "fill", op.frame)
                    i = op.addr - BASE
                    flash[i : i + op.count * BLOCK] = b"\xff" * (op.count * BLOCK)
                    sources[i : i + op.count * BLOCK] = [None] * (op.count * BLOCK)
                case OpKind.END if pending is not None:
                    raise FormatError(f"frame {op.frame}: the image ends before block {pending:#x} is programmed")
        return flash, sources

    def byte(self, addr: int) -> int:
        """The flash byte at ``addr``."""
        return self.flash[addr - BASE]

    @property
    def crc_stored(self) -> int:
        """The image CRC as stored at 0xfffe."""
        return int.from_bytes(self.flash[CRC_AT - BASE :], "big")

    @property
    def crc_computed(self) -> int:
        """CRC-16/CMS over 0x9100-0xfffd, as the bootloader checks it."""
        return fc.crc16_cms(bytes(self.flash[IMAGE.start - BASE : CRC_AT - BASE]))

    @property
    def crc_ok(self) -> bool:
        """Whether the bootloader would start this image."""
        return self.crc_stored == self.crc_computed

    @property
    def reset(self) -> int:
        """Where the image's reset vector points."""
        return int.from_bytes(self.flash[VECTORS.start - BASE + 2 : VECTORS.start - BASE + 4], "big")

    def patched(self, patches: list[Patch]) -> Image:
        """A new image with the patches applied in the stream and the image CRC recomputed."""
        users: dict[int, int] = {}  # stream offset -> how many flash bytes it supplies
        for src in self.sources:
            if src is not None:
                users[src] = users.get(src, 0) + 1
        stream, done = bytearray(self.stream), set()
        where: dict[int, int] = {}  # flash address -> stream offset, for every patched byte and the CRC
        for a in (CRC_AT, CRC_AT + 1):
            if (src := self.sources[a - BASE]) is None:
                raise ValueError(f"the image does not write its CRC at {a:#06x}")
            where[a] = src
        for p in patches:
            if done & set(p.span):
                raise ValueError(f"{p.origin}: overlaps another patch")
            if any(a >= CRC_AT for a in p.span):
                raise ValueError(
                    f"{p.origin}: {CRC_AT:#x}-{CRC_AT + 1:#x} is the image CRC, which is set automatically"
                )
            for a in p.span:
                if a not in IMAGE or (src := self.sources[a - BASE]) is None:
                    raise ValueError(f"{p.origin}: {a:#06x} is not written by this image (see `info`)")
                if users[src] != 1:
                    raise ValueError(f"{p.origin}: the byte for {a:#06x} also lands elsewhere in flash")
                where[a] = src
            found = bytes(self.byte(a) for a in p.span)
            if found != p.old:
                raise ValueError(f"{p.origin}: expected {p.old.hex()} at {p.addr:#06x}, the image has {found.hex()}")
            for a, b in zip(p.span, p.new):
                stream[where[a]] = b
            done |= set(p.span)
        crc = Image.from_stream(bytes(stream)).crc_computed.to_bytes(2, "big")
        for a, b in zip((CRC_AT, CRC_AT + 1), crc):
            stream[where[a]] = b
        return Image.from_stream(bytes(stream), self.name)

    def spare(self, minimum: int = 16) -> Ranges:
        """Runs of 0xff in the application that the image writes: room for patched-in code."""
        ff = (a for a in range(VECTORS.stop, CRC_AT) if self.sources[a - BASE] is not None and self.byte(a) == 0xFF)
        return Ranges(r for r in Ranges.from_addresses(ff) if r[1] - r[0] + 1 >= minimum)

    @property
    def written(self) -> Ranges:
        """Flash that writes supply, and so can be patched in place."""
        return Ranges.from_addresses(a for a in IMAGE if self.sources[a - BASE] is not None)

    @property
    def fills(self) -> Ranges:
        """Flash that fill operations set to 0xff."""
        return Ranges((op.addr, op.addr + op.count * BLOCK - 1) for op in self.ops if op.kind is OpKind.FILL)

    def summary(self) -> str:
        """What the image writes where, and the room it leaves for patches."""
        n = {k: sum(op.kind is k for op in self.ops) for k in OpKind}
        return "\n".join(
            [
                self.name,
                f"  stream     {len(self.stream)} bytes, {-(-len(self.stream) // FRAME)} frames",
                f"  operations {n[OpKind.WRITE]} writes, {n[OpKind.PROGRAM]} block programs, {n[OpKind.FILL]} fills",
                f"  reset      -> {self.reset:#06x}",
                f"  written    {self.written}",
                f"  filled     {self.fills}  (0xff, not patchable in place)",
                f"  0xff runs the image writes (patchable, >= 16 B): {self.spare()}",
                f"  bootloader {BOOTLOADER.start:#06x}-{BOOTLOADER.stop - 1:#06x}  (never in an image)",
                f"  image CRC  {self.crc_stored:04x} at {CRC_AT:#06x}: {'OK' if self.crc_ok else 'WRONG'}",
            ]
        )

    def changed_from(self, other: Image) -> set[int]:
        """Flash addresses whose byte differs from ``other``."""
        return {a for a in IMAGE if self.byte(a) != other.byte(a)}

    def save_flash(self, path: str) -> None:
        """Write the flash as a 32 KiB file from 0x8000 (0xff where the bootloader is)."""
        Path(path).write_bytes(self.flash)

    def save_enc(self, path: str) -> str:
        """Encrypt the stream into an .enc file; returns the file's sha256."""
        text = fc.EncFile.encrypt(self.stream).save(path)
        return hashlib.sha256(text.encode()).hexdigest()

    @staticmethod
    def build(*frames: list[Op]) -> bytes:
        """A stream from operations, one list per frame; every frame but the last is padded to full size."""
        out = b""
        for k, ops in enumerate(frames):
            body = MAGIC + b"".join(op.encode() for op in ops) + bytes([END_OF_FRAME])
            out += body if k == len(frames) - 1 else body.ljust(FRAME, b"\0")
        return out


class SelfTest:
    """Checks the catalogue images, every rule against a stream built to break it, and patching."""

    BLK = bytes(range(BLOCK))

    def __init__(self) -> None:
        self.results: list[bool] = []

    def check(self, name: str, ok: bool, detail: str = "") -> None:
        """Record and print one result."""
        self.results.append(ok)
        print(f"  {'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail and not ok else ""))

    def accepted(self, name: str, stream: bytes, want: bytes) -> None:
        """The stream must be accepted and put ``want`` at 0x9100."""
        try:
            self.check(name, Image.from_stream(stream).flash[0x1100 : 0x1100 + len(want)] == want, "wrong flash")
        except FormatError as e:
            self.check(name, False, str(e))

    def refused(self, name: str, stream: bytes, expect: str) -> None:
        """The stream must be refused, for the reason containing ``expect``."""
        try:
            Image.from_stream(stream)
        except FormatError as e:
            self.check(name, expect in str(e), f"refused for another reason: {e}")
        else:
            self.check(name, False, "accepted")

    def patch_refused(self, im: Image, name: str, patches: list[Patch], expect: str) -> None:
        """Patching must fail, for the reason containing ``expect``."""
        try:
            im.patched(patches)
        except ValueError as e:
            self.check(f"refuses patching {name}", expect in str(e), str(e))
        else:
            self.check(f"refuses patching {name}", False, "accepted")

    def catalogue(self, encs: list[Path]) -> None:
        """Every image in the folder loads and has a correct image CRC."""
        print(f"catalogue ({len(encs)} images)")
        for path in encs:
            try:
                self.check(path.name, Image.load(str(path)).crc_ok, "image CRC wrong")
            except (OSError, ValueError) as e:
                self.check(path.name, False, str(e))

    def rules(self) -> None:
        """Each rule refuses a synthetic stream that breaks it, and accepts ones that keep it."""
        print("synthetic streams")
        W, P, F = OpKind.WRITE, OpKind.PROGRAM, OpKind.FILL
        END, blk, build = Op(OpKind.END), self.BLK, Image.build
        self.accepted("minimal image", build([Op(W, 0x9100, blk)], [Op(P, 0x9100), Op(F, 0x9180, count=2), END]), blk)
        split = build([Op(W, 0x9100, blk[:0x40])], [Op(W, 0x9140, blk[0x40:]), Op(P, 0x9100), END])
        self.accepted("a block written in two parts", split, blk)
        self.refused("write runs past its block", build([Op(W, 0x9101, blk)], [Op(P, 0x9100), END]), "past its block")
        self.refused(
            "writes for one block programmed into another",
            build([Op(W, 0x9200, blk)], [Op(P, 0x9100), END]),
            "programmed into",
        )
        self.refused(
            "write to a second block before the first is programmed",
            build([Op(W, 0x9100, blk[:0x40]), Op(W, 0x9200, blk[:0x10]), Op(P, 0x9100), END]),
            "before block",
        )
        self.refused(
            "block programmed with bytes no write supplied",
            build([Op(W, 0x9100, blk[:0x40]), Op(P, 0x9100), END]),
            "no write supplied",
        )
        self.refused("program inside the bootloader", build([Op(W, 0x8000, blk)], [Op(P, 0x8000), END]), "inside")
        self.refused("program not block-aligned", build([Op(W, 0x9100, blk)], [Op(P, 0x9140), END]), "inside")
        self.refused("fill past the end of flash", build([Op(F, 0xFF80, count=2), END]), "inside")
        self.refused("image ends with writes not programmed", build([Op(W, 0x9100, blk), END]), "ends before")
        self.refused("no end-of-image operation", build([Op(W, 0x9100, blk)], [Op(P, 0x9100)]), "no end")
        self.refused("frame after the end", build([Op(F, 0x9100, count=1), END], []), "follows the end")
        self.refused("frame without magic", bytes(4) + build([END])[4:], "does not start")
        self.refused("unknown operation", build([END]).replace(bytes([OpKind.END.value]), b"\x35"), "unknown operation")
        self.refused("operation cut off by the frame end", build([Op(W, 0x9100, blk)], [])[:-25], "cut off")

    def patching(self, im: Image) -> None:
        """Patch refusals, and a patch that changes exactly its bytes and survives encryption."""
        print(f"patching {im.name}")
        ff = im.spare()[0][0]
        self.patch_refused(
            im, "when OLD does not match", [Patch.parse(f"{im.reset:#x}:{im.byte(im.reset) ^ 1:02x}:00")], "expected"
        )
        self.patch_refused(im, "the image CRC", [Patch.parse(f"{CRC_AT:#x}:{im.crc_stored:04x}:0000")], "image CRC")
        self.patch_refused(im, "the bootloader", [Patch.parse("0x8100:ff:00")], "not written")
        self.patch_refused(im, "flash only filled", [Patch.parse(f"{im.fills[0][0]:#x}:ff:00")], "not written")
        self.patch_refused(
            im, "overlapping patches", [Patch.parse(f"{ff:#x}:ff:00"), Patch.parse(f"{ff:#x}:ff:01")], "overlaps"
        )
        new = im.patched([Patch.parse(f"{ff:#x}:ffff:1234")])
        changed = new.changed_from(im)
        ok = new.crc_ok and changed - {CRC_AT, CRC_AT + 1} == {ff, ff + 1}
        self.check("a patch changes exactly its bytes and the CRC", ok, f"changed {sorted(changed)}")
        back = Image.from_stream(fc.EncFile.from_text(fc.EncFile.encrypt(new.stream).to_text()).decrypt())
        self.check("a patched image survives encryption", back.flash == new.flash)

    def run(self, folder: str) -> bool:
        """All checks; True if every one passed."""
        encs = sorted(Path(folder).glob("stm8-*.enc"))
        self.catalogue(encs)
        self.rules()
        # the newest image with both a fill and spare 0xff, so every patch check applies
        usable = [im for im in map(Image.load, map(str, encs)) if im.spare() and im.fills]
        if usable:
            self.patching(usable[-1])
        print(f"\n{sum(self.results)}/{len(self.results)} passed")
        return all(self.results)


def main() -> int:
    """Command line."""
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    v = sub.add_parser("verify", help="check frame CRCs, the operation stream and the image CRC")
    v.add_argument("images", nargs="+")
    i = sub.add_parser("info", help="what the image writes where, and room for patches")
    i.add_argument("image")
    fl = sub.add_parser("flatten", help="write the 32 KiB flash image (base 0x8000)")
    fl.add_argument("image")
    fl.add_argument("out")
    pa = sub.add_parser("patch", help="change bytes in place, fix the image CRC, write a new .enc")
    pa.add_argument("image")
    pa.add_argument("out")
    pa.add_argument("patches", nargs="*", metavar="ADDRESS:OLD:NEW")
    pa.add_argument("-f", "--file", action="append", default=[], help="file with one ADDRESS OLD NEW per line")
    st = sub.add_parser("selftest", help="check every stm8-*.enc in a folder, and every rule against broken streams")
    st.add_argument("dir")
    a = ap.parse_args()
    match a.cmd:
        case "verify":
            worst = 0
            for path in a.images:
                try:
                    im = Image.load(path)
                except (OSError, ValueError) as e:
                    print(f"{Path(path).name}: BAD -- {e}")
                    worst = 1
                    continue
                if not im.crc_ok:
                    print(f"{im.name}: BAD -- image CRC {im.crc_computed:04x}, stored {im.crc_stored:04x}")
                    worst = 1
                else:
                    print(f"{im.name}: OK")
            return worst
        case "info":
            im = Image.load(a.image)
            print(im.summary())
            return 0 if im.crc_ok else 1
        case "flatten":
            im = Image.load(a.image)
            im.save_flash(a.out)
            hole = f"{BOOTLOADER.start:#06x}-{BOOTLOADER.stop - 1:#06x}"
            print(f"{im.name} -> {a.out}  ({SIZE} bytes, base {BASE:#06x}; {hole} is a 0xff placeholder)")
            if not im.crc_ok:
                print("  ! the image CRC is wrong; the bootloader would not start this image", file=sys.stderr)
            return 0 if im.crc_ok else 1
        case "patch":
            im = Image.load(a.image)
            if not im.crc_ok:
                raise ValueError(f"{a.image}: the image CRC is wrong; refusing to patch it")
            patches = [Patch.parse(s) for s in a.patches] + [p for f in a.file for p in Patch.from_file(f)]
            if not patches:
                raise ValueError("no patches given")
            new = im.patched(patches)
            for p in patches:
                print(f"  {p.addr:#06x}  {p.old.hex()} -> {p.new.hex()}   ({p.origin})")
            print(f"  {CRC_AT:#06x}  {im.crc_stored:04x} -> {new.crc_stored:04x}   (image CRC)")
            digest = new.save_enc(a.out)
            back = Image.load(a.out)  # an independent check of what was written
            changed = back.changed_from(im)
            expected = {x for p in patches for x, o, n in zip(p.span, p.old, p.new) if o != n}
            expected |= changed & {CRC_AT, CRC_AT + 1}
            if not back.crc_ok or changed != expected:
                raise ValueError(f"{a.out}: the written image failed verification -- do not install it")
            print(f"{a.out}: OK, {len(changed)} flash bytes changed, sha256 {digest}")
            return 0
        case "selftest":
            return 0 if SelfTest().run(a.dir) else 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
