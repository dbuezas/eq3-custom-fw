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
"""Decrypt and encrypt eQ-3 CC-RT-BLE thermostat-chip firmware files (``stm8-*.enc``).

    python3 firmware_crypto.py decrypt   stm8-1.48.enc  stm8-1.48.stream.bin
    python3 firmware_crypto.py encrypt   stm8-1.48.stream.bin  out.enc
    python3 firmware_crypto.py roundtrip stm8-1.48.enc              # frame CRCs, key, byte-identical re-encryption
    python3 firmware_crypto.py selftest  ../webapp/public/firmware  # roundtrip for every stm8-*.enc in a folder

This only transforms files; it never talks to a thermostat. What it decrypts is not a picture of flash but a
stream of operations for the thermostat's bootloader ("write these bytes, program that block"); firmware_image.py
reads that stream, turns it into a flash image, and patches it. FIRMWARE.md describes the whole format.

An ``.enc`` file is hex text. Decoded, it is a run of frames

    <length N: 2 bytes, big-endian> <N-2 bytes of ciphertext> <CRC: 2 bytes, big-endian>

with a CRC-16/CMS (poly 0x8005, init 0xffff, no reflection, xorout 0) over each frame's ciphertext. The bootloader
checks that CRC before it decrypts the frame and rejects a frame that fails it without advancing its decryption,
so a rejected frame can be sent again. eQ-3's files carry 144 bytes of ciphertext per frame and the rest in the
last one; the bootloader needs a multiple of 16.

The ciphertext of all frames, concatenated, is one AES-256-CBC chain; it does not restart per frame. Key and IV
are the same for every image eQ-3 has shipped (1.05-1.48) and for this project's 2.x images. Both are stored in
the thermostat chip's resident bootloader (key at 0x8f9a, IV at 0x8fec). With the right key every decrypted frame
starts with 98 fe 87 39, which ``roundtrip`` and ``selftest`` check for every frame.
"""

from __future__ import annotations

import argparse
import sys
from dataclasses import dataclass
from pathlib import Path

from Crypto.Cipher import AES

KEY = bytes.fromhex("ad8e21f4150398dca5b175e56792b140dc8a06a873d506859f8aec7fb0da9be6")
IV = bytes.fromhex("32b8e72f89085b2a6a8bcdf7057696ac")

BLOCK = 16
FRAME = 144  # ciphertext bytes per frame as eQ-3 cuts them (9 AES blocks); the last frame holds what is left
MAGIC = bytes.fromhex("98fe8739")  # every decrypted frame starts with this


def crc16_cms(data: bytes) -> int:
    """CRC-16/CMS: poly 0x8005, init 0xffff, no reflection, xorout 0."""
    crc = 0xFFFF
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x8005) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc


def frames_without_magic(stream: bytes) -> list[int]:
    """Indices of decrypted frames that do not start with MAGIC: none if key and IV are right."""
    return [n for n, off in enumerate(range(0, len(stream), FRAME)) if stream[off : off + 4] != MAGIC]


@dataclass(frozen=True, slots=True)
class Frame:
    """One frame of an .enc file: its ciphertext and the CRC stored with it."""

    ciphertext: bytes
    crc: int

    @classmethod
    def of(cls, ciphertext: bytes) -> Frame:
        """A frame for ``ciphertext``, with its CRC computed."""
        return cls(ciphertext, crc16_cms(ciphertext))

    @property
    def crc_ok(self) -> bool:
        """Whether the stored CRC matches the ciphertext, as the bootloader checks it."""
        return crc16_cms(self.ciphertext) == self.crc

    def encode(self) -> bytes:
        """The frame as it appears in the decoded file."""
        return (len(self.ciphertext) + 2).to_bytes(2, "big") + self.ciphertext + self.crc.to_bytes(2, "big")


@dataclass(slots=True)
class EncFile:
    """An .enc file: frames whose ciphertexts form one AES-256-CBC chain."""

    frames: list[Frame]

    @classmethod
    def from_bytes(cls, raw: bytes) -> EncFile:
        """Split decoded .enc bytes into frames."""
        frames, i = [], 0
        while i < len(raw):
            if i + 2 > len(raw):
                raise ValueError(f"truncated length field at offset {i}")
            n = int.from_bytes(raw[i : i + 2], "big")
            body = raw[i + 2 : i + 2 + n]
            if len(body) != n or n < 2:
                raise ValueError(f"frame at offset {i} wants {n} bytes, {len(body)} present")
            frames.append(Frame(body[:-2], int.from_bytes(body[-2:], "big")))
            i += 2 + n
        return cls(frames)

    @classmethod
    def from_text(cls, text: str) -> EncFile:
        """Parse the hex text of an .enc file."""
        return cls.from_bytes(bytes.fromhex(text.strip()))

    @classmethod
    def load(cls, path: str | Path) -> EncFile:
        """Read an .enc file."""
        return cls.from_text(Path(path).read_text())

    @classmethod
    def encrypt(cls, stream: bytes, iv: bytes = IV) -> EncFile:
        """Encrypt a decrypted stream, cut into frames the way eQ-3 cuts them."""
        if len(stream) % BLOCK:
            raise ValueError(f"the stream is {len(stream)} bytes, not a multiple of {BLOCK}")
        cipher = AES.new(KEY, AES.MODE_CBC, iv=iv).encrypt(stream)
        return cls([Frame.of(cipher[off : off + FRAME]) for off in range(0, len(cipher), FRAME)])

    @property
    def bad_frames(self) -> list[int]:
        """Indices of frames whose CRC is wrong."""
        return [n for n, f in enumerate(self.frames) if not f.crc_ok]

    def decrypt(self, iv: bytes = IV) -> bytes:
        """The decrypted stream. Frame CRCs are not checked here; see ``bad_frames``."""
        cipher = b"".join(f.ciphertext for f in self.frames)
        if len(cipher) % BLOCK:
            raise ValueError(f"the ciphertext is {len(cipher)} bytes, not a multiple of {BLOCK}")
        return AES.new(KEY, AES.MODE_CBC, iv=iv).decrypt(cipher)

    def to_bytes(self) -> bytes:
        """The decoded file."""
        return b"".join(f.encode() for f in self.frames)

    def to_text(self) -> str:
        """The file as eQ-3 writes it: upper-case hex."""
        return self.to_bytes().hex().upper()

    def save(self, path: str | Path) -> str:
        """Write the file; returns its text."""
        text = self.to_text()
        Path(path).write_text(text)
        return text

    def problems(self, iv: bytes = IV) -> list[str]:
        """What is wrong with the file: frame CRCs, frames not decrypting to MAGIC, re-encryption not identical."""
        out = []
        if bad := self.bad_frames:
            out.append(f"{len(bad)} frame CRC error(s), first: {bad[:5]}")
        stream = self.decrypt(iv)
        if wrong := frames_without_magic(stream):
            out.append(f"{len(wrong)} frame(s) do not decrypt to {MAGIC.hex(' ')} (wrong key/IV, or not an image)")
        if EncFile.encrypt(stream, iv).to_bytes() != self.to_bytes():
            out.append("re-encryption is not byte-identical")
        return out


def main() -> int:
    """Command line."""
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--iv", default=IV.hex(), metavar="HEX32", help="use another IV (32 hex digits)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser("decrypt", help=".enc -> decrypted stream")
    d.add_argument("enc")
    d.add_argument("out")
    e = sub.add_parser("encrypt", help="decrypted stream -> .enc")
    e.add_argument("plain")
    e.add_argument("out")
    r = sub.add_parser("roundtrip", help="check one .enc: frame CRCs, key and IV, byte-identical re-encryption")
    r.add_argument("enc")
    s = sub.add_parser("selftest", help="roundtrip every stm8-*.enc in a folder")
    s.add_argument("dir")
    a = ap.parse_args()

    iv = bytes.fromhex(a.iv)
    if len(iv) != BLOCK:
        ap.error(f"--iv must be {BLOCK} bytes")
    match a.cmd:
        case "decrypt":
            enc = EncFile.load(a.enc)
            if bad := enc.bad_frames:
                print(
                    f"  ! {len(bad)} frame(s) fail their CRC, first: {bad[:5]} -- the file is corrupt", file=sys.stderr
                )
            stream = enc.decrypt(iv)
            Path(a.out).write_bytes(stream)
            print(f"decrypted {a.enc} -> {a.out}  ({len(stream)} bytes)")
            if frames_without_magic(stream):
                print("  ! the result is not a thermostat image (wrong key/IV?)", file=sys.stderr)
                return 1
        case "encrypt":
            text = EncFile.encrypt(Path(a.plain).read_bytes(), iv).save(a.out)
            print(f"encrypted {a.plain} -> {a.out}  ({len(text) // 2} bytes of frames)")
        case "roundtrip" | "selftest":
            paths = [Path(a.enc)] if a.cmd == "roundtrip" else sorted(Path(a.dir).glob("stm8-*.enc"))
            if not paths:
                ap.error(f"no stm8-*.enc in {a.dir}")
            failed = 0
            for p in paths:
                problems = EncFile.load(p).problems(iv)
                print(f"{p.name}: " + ("PASS" if not problems else "FAIL -- " + "; ".join(problems)))
                failed += bool(problems)
            if a.cmd == "selftest":
                print(f"\n{len(paths) - failed}/{len(paths)} passed")
            return 1 if failed else 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
