#!/usr/bin/env python3
"""Install firmware on an eQ-3 CC-RT-BLE thermostat -- both of its chips, in one command.

    python3 flash.py --list                    # which thermostats are in range
    python3 flash.py <device>                  # install the newest version
    python3 flash.py <device> --versions       # what is on offer
    python3 flash.py <device> --release 1.48   # go back to an original eQ-3 version
    python3 flash.py <device> --adapter hci0   # Linux, if you have more than one Bluetooth adapter

<device> is whatever `--list` prints for it: a UUID on macOS, a MAC address on Linux. You can save a
name for one in ~/.config/eq3-firmware-mod/devices.json and use that instead.

    pip install -r requirements.txt

IT DOES BOTH CHIPS AND THERE IS NO OPTION TO DO ONE. A thermostat is two processors -- one runs the
heating, the other carries Bluetooth -- and they have to agree about what they say to each other. So
a version means both images or neither. That is not a missing feature.

WHAT YOU WILL SEE. It connects once, sends the thermostat's image, then the radio's, and prints a
percentage as each goes. Allow a few minutes. **The connection dropping at the very end is success**:
the radio restarts into its new image, which kills the link it was being flashed over. It says so
when that happens.

IF THE THERMOSTAT HALF FAILS, IT STOPS AND LEAVES THE RADIO ALONE. Between the two it waits for the
thermostat's own bootloader to say it took the image, then for the restarted thermostat to answer
with its new version. If a packet or an answer is lost on the way, it goes on from where it was. If
the connection drops, or it cannot go on, it stops and starting again is up to you. The display then
stays on UPD and the thermostat still takes an update: leave the batteries in and run this again.
Carrying on to the radio is what would leave you with neither. It writes a log and
tells you where. At the end it reconnects and reads which image the radio runs, and says DONE only
when that is the new one.

AFTERWARDS the thermostat asks for the date and does nothing at all until it has one -- no heating,
no measuring, no broadcasts. Set it from the web page, from eQ-3's own app, or from Home Assistant.
That is normal and is not a failed update.

IT ONLY EVER WRITES FIRMWARE. It does not read your settings, change anything on the thermostat, or
touch its schedule.
"""
import argparse
import asyncio
import binascii
import hashlib
import json
import os
import re
import struct
import sys
import tempfile
import time

from bleak import BleakClient, BleakScanner

# ---------------------------------------------------------------- what is where ----
HERE = os.path.dirname(os.path.abspath(__file__))
FIRMWARE = os.path.join(HERE, "..", "webapp", "public", "firmware")
ALIAS_PATH = os.path.expanduser("~/.config/eq3-firmware-mod/devices.json")

IS_MACOS = sys.platform == "darwin"

ADV_NAME = "CC-RT-BLE"      # the DEFAULT advertised name -- every un-renamed unit shares it, so it
                            # identifies the MODEL and never a particular thermostat.
ADV_PREFIX = "eQ3-"         # a renamed 2.00 unit airs its custom name behind this, so a rename does
                            # not hide it from a filter.
BTHOME_UUID = "0000fcd2-0000-1000-8000-00805f9b34fb"   # aired by 2.00 whatever it is called

_MAC_RE = re.compile(r"^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$")
_UUID_RE = re.compile(r"^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$")

# The thermostat's command pair, reached through the radio's relay.
MCU_WRITE = "3fa4585a-ce4a-3bad-db4b-b8df8179ea09"
MCU_NOTIFY = "d0e8434d-cd29-0996-af41-6c90f4e0eb2a"
# The radio's own WICED OTA pair, and the record in the same service that says which image it runs:
# product (2 bytes, little-endian), then major and minor. A stock radio answers it as readily as ours.
OTA_CONTROL = "e3dd50bf-f7a7-4e99-838e-570a086c666b"
OTA_DATA = "92e86c7a-d961-4091-b74f-2409e72efe36"
APP_INFO = "347f7608-2e2d-47eb-913b-75d4edc4de3b"

# How the thermostat transfer ends when it took the image; `flash_thermostat` has the others.
TOOK_IT = ("FINISHED", "DELIVERED")

WS_STATUS = {0: "OK", 1: "Unsupported command", 2: "Illegal state",
             3: "Verification failed (CRC mismatch)", 4: "Invalid image",
             5: "Invalid image size", 6: "More data needed",
             7: "Invalid app ID", 8: "Invalid version"}

# EVERY BLUETOOTH STEP HAS A TIME LIMIT, because the failure it prevents is silence. A thermostat
# that asks for a PIN refuses to let a computer subscribe to it, and on Linux the operating system
# does not report that: it waits for somebody to type the PIN, and this tool waited with it --
# measured at 17 minutes before it was killed, printing nothing. A step that has not finished in
# STEP_LIMIT seconds stops the run and says what to do, and stopping at any step is safe (see
# STALL_* below for why).
STEP_LIMIT = 10.0


class Stalled(Exception):
    """A Bluetooth step that did not finish in time. The message is the whole advice to the owner."""


STALL_PIN = ("the thermostat did not let this computer subscribe to it. It most likely asks for a "
             "PIN: turn the PIN off in the thermostat's Bluetooth menu, then run this again. "
             "Nothing was sent.")
# What a person does after a thermostat update that stopped. Short, or it is not read.
GO_ON = ("DO NOT REMOVE THE BATTERIES. That can change the pairing PIN, and the display cannot show it\n"
         "while it says UPD. Keep this computer paired if you paired it, and run this again.")
STALL_STM8 = "the connection to the thermostat stalled.\n" + GO_ON
STALL_RADIO = ("the connection stalled during the radio's update. The radio only switches to a new "
               "image after the final check, so it is still running its old one: run this again.")


async def bounded(step, advice, limit=None):
    try:
        return await asyncio.wait_for(step, limit or STEP_LIMIT)
    except asyncio.TimeoutError:
        raise Stalled(advice) from None


# ---------------------------------------------------------------- finding a device ----
# A MAC DOES NOT IDENTIFY A DEVICE ON macOS. CoreBluetooth never exposes the hardware address; it
# hands out a UUID of its own, unique per (computer, device) and never transmitted. So a MAC matches
# nothing there and the failure is silent -- "did not advertise" while the thermostat sits in front of
# you. `--list` is how you get the identifier this computer needs. Linux is unaffected: a MAC goes
# straight to find_device_by_address.
#
# There is no fall back to matching by name, deliberately. Every un-renamed thermostat airs the same
# one, so that would flash whichever answered first -- harmless with one in the house, not harmless
# with two.
def load_aliases():
    try:
        with open(ALIAS_PATH) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def dealias(spec):
    """A saved name -> its address, matched without regard to case."""
    aliases = load_aliases()
    if spec in aliases:
        return aliases[spec]
    for k, v in aliases.items():
        if k.lower() == spec.lower():
            return v
    return spec


async def find_all(adapter=None, timeout=15):
    """Every thermostat in range, as (device, advertised name).

    A DETECTION CALLBACK, never BleakScanner.discover(): discover() returns an end-of-run snapshot and
    drops adverts without saying so, which comes back empty for a device that is airing perfectly.
    Measured: a 15 s discover() printed nothing for a unit half a metre away that had just answered.

    Three tests, because a renamed unit is still one of ours and each covers what the others miss: the
    default name, the prefix a renamed 2.00 unit keeps, and BThome service data, which survives a
    rename and arrives even when the name does not.
    """
    seen = {}

    def cb(dev, adv):
        # adv.local_name first: on macOS dev.name is routinely None while the advert carries it.
        name = adv.local_name or dev.name or ""
        if (name == ADV_NAME or name.startswith(ADV_PREFIX)
                or BTHOME_UUID in (adv.service_data or {})):
            seen[dev.address] = (dev, name)

    kw = {"bluez": {"adapter": adapter}} if adapter else {}
    scanner = BleakScanner(cb, **kw)
    await scanner.start()
    try:
        await asyncio.sleep(timeout)
    finally:
        await scanner.stop()
    return list(seen.values())


async def resolve(spec, adapter=None, timeout=20):
    """A device for `spec`, or RuntimeError saying what to do instead."""
    spec = dealias(spec)
    if _UUID_RE.match(spec) or (_MAC_RE.match(spec) and not IS_MACOS):
        kw = {"timeout": timeout}
        if adapter:
            kw["adapter"] = adapter
        dev = await BleakScanner.find_device_by_address(spec, **kw)
        if dev is None:
            raise RuntimeError(f"{spec} did not advertise within {timeout} s")
        return dev
    if IS_MACOS and _MAC_RE.match(spec):
        found = []
        try:
            found = await find_all(adapter)
        except Exception:                                   # noqa: BLE001
            pass
        listing = "\n".join(f"    {d.address}   {n}" for d, n in found) or "    (none in range)"
        raise RuntimeError(
            f"{spec} is a MAC, and macOS cannot match one -- it identifies devices by its own UUID.\n"
            f"  Use one of these instead, or save it as a name in {ALIAS_PATH}:\n{listing}")
    raise RuntimeError(f"{spec!r} is not an address this computer can use, or a name in {ALIAS_PATH}")


class ConnectFailed(Exception, SystemExit):
    """Every attempt failed. Both bases are load-bearing: `except Exception` catches it, and uncaught
    it still exits 1 with the message rather than a traceback."""


async def connect(spec, adapter=None, timeout=30, tries=4, budget=75.0):
    """Discover, then connect -- retrying the PAIR, with a wall clock across all attempts.

    Never hand a bare address to BleakClient: on Linux that depends on BlueZ still holding a cached
    object, which it may have pruned when the advert changed, and on macOS it cannot work at all. The
    object can also vanish between discovery and connect, which is a race rather than a state -- so
    the answer is to re-discover and try again.

    The discovery is INSIDE the retry: it starts an active scan, and a computer already scanning
    answers "operation in progress", which is transient and must be retried rather than fatal.

    It retries the CONNECT and nothing else. A retry wrapped around a whole transfer would re-enter a
    partially written image, which is far worse than the race it would fix.
    """
    deadline = time.monotonic() + budget
    last = None
    heard = False           # did a scan find it? Then it is in range, and a refusal has another cause
    for attempt in range(tries):
        left = deadline - time.monotonic()
        if left <= 1.0:
            raise ConnectFailed(f"could not reach {spec} within {budget:.0f}s "
                                f"({attempt} attempt(s)); last failure: {last}"
                                + (HELD_ELSEWHERE if heard else ""))
        client = None
        if attempt:
            print(f"    retry {attempt + 1}/{tries} after {last}")
        try:
            dev = await resolve(spec, adapter=adapter, timeout=max(5.0, min(20.0, left)))
            heard = True
            client = BleakClient(dev,
                                 timeout=max(5.0, min(timeout, deadline - time.monotonic())))
            await client.connect()
            # A connection is not usable until its services resolve, and connect() can return first.
            # Asking here keeps the failure where the answer is still a retry.
            _ = client.services
            return client
        except RuntimeError as e:                           # resolve() could not find it
            last = str(e)
        except Exception as e:                              # noqa: BLE001  connect races, refusals
            last = f"{type(e).__name__}: {e}"
            if client is not None:
                try:
                    await client.disconnect()               # never leave a half-open link behind
                except Exception:                           # noqa: BLE001
                    pass
        await asyncio.sleep(1.0 + attempt)
    raise ConnectFailed(
        f"could not reach {spec} after {tries} attempts -- last: {last}"
        + (HELD_ELSEWHERE if heard else
           "\n  If it IS in range (--list), this is your computer's Bluetooth rather than the thermostat:\n"
           "  turn Bluetooth off and on, or on Linux `bluetoothctl remove <MAC>` to drop a stale entry."))


# HEARD BUT NOT CONNECTABLE IS USUALLY SOMEBODY ELSE'S LINK `[owner]`. The thermostat takes one
# connection at a time and keeps broadcasting while it is held, so a unit the scan found and could not
# open is most often held by Home Assistant's own thermostat integration `[manually verified]`.
HELD_ELSEWHERE = (
    "\n  It IS broadcasting, so it is in range. Something else is probably connected to it -- the"
    "\n  thermostat takes one connection at a time. If Home Assistant manages this thermostat, disable"
    "\n  it there (or close any other app using it) and try again. Your computer's Bluetooth is the"
    "\n  other suspect: turn it off and on, or on Linux `bluetoothctl remove <MAC>`.")


# ---------------------------------------------------------------- what to install ----
# THE WEB PAGE READS THIS SAME FILE -- `../webapp/public/firmware/catalogue.json`, the same list,
# file names and SHA-256. One list means the two can never disagree about which versions exist, and
# neither can offer an image that is not on disk beside it.
def load_catalogue():
    path = os.path.join(FIRMWARE, "catalogue.json")
    if not os.path.isfile(path):
        sys.exit(f"no firmware catalogue at {os.path.normpath(path)} -- this folder is incomplete")
    # NEWEST FIRST, SORTED HERE rather than trusted from the file, as the web page does: the file
    # lists a frozen release of ours before the current one, so "the first of ours" read 2.00 once
    # 2.01 existed. Compared part by part, so 1.10 sorts above 1.9.
    return sorted(json.load(open(path))["releases"],
                  key=lambda r: [int(p) for p in r["version"].split(".")], reverse=True)


def pick(releases, want):
    """`--release X`, or the newest of ours. `load_catalogue` sorts the list newest-first."""
    if want:
        for r in releases:
            if r["version"] == want:
                return r
        sys.exit(f"no release {want}. Offered: {', '.join(r['version'] for r in releases)}")
    ours = next((r for r in releases if r.get("mod")), None)
    if not ours:
        sys.exit("the catalogue offers no release of ours -- only stock. Pass --release to choose one.")
    return ours


def image(entry):
    """One chip's file, checked against the catalogue before a byte is sent.

    Not ceremony: these bytes are about to be written into a thermostat's flash, and a truncated or
    half-copied file looks exactly like a good one at the point of no return.
    """
    path = os.path.join(FIRMWARE, entry["file"])
    if not os.path.isfile(path):
        sys.exit(f"{entry['file']} is named by the catalogue but is not in {os.path.normpath(FIRMWARE)}")
    raw = open(path, "rb").read()
    # The hash is over the FILE; `bytes` is what REACHES THE DEVICE, and for the thermostat those
    # differ by exactly two -- its payload ships as hex TEXT, the form eQ-3's own updater used, so the
    # file is twice the firmware. Comparing the file's length against `bytes` fails every .enc.
    payload = len(bytes.fromhex("".join(raw.decode().split()))) if path.endswith(".enc") else len(raw)
    if payload != entry["bytes"]:
        sys.exit(f"{entry['file']} carries {payload} bytes of firmware, the catalogue says {entry['bytes']}")
    if hashlib.sha256(raw).hexdigest() != entry["sha256"]:
        sys.exit(f"{entry['file']} does not match its catalogue hash -- refusing to install it")
    return path


# ---------------------------------------------------------------- the thermostat ----
def parse_chunks(raw):
    """Split the payload into the chunks the bootloader expects: 2-byte length, then that many."""
    out, i = [], 0
    while i < len(raw):
        n = ((raw[i] << 8) | raw[i + 1]) + 2
        if n > len(raw) - i:
            break
        out.append(raw[i:i + n])
        i += n
    return out


# HOW THE THERMOSTAT'S BOOTLOADER BEHAVES WHEN SOMETHING GOES WRONG, and so what a sender may do.
# `../webapp/src/device/flash.ts` follows the same rules with the same numbers.
#
#   - A chunk may be sent again only after `a1 33`. After a missing answer or a refused write the
#     bootloader has either taken the chunk or is in the middle of it, and then a repeat is refused.
#   - It counts bytes, so it can be asked which of the two it is. A filler packet stands in for a
#     missing one, and when the count is full it finds the chunk damaged and says `a1 33`. If it had
#     the whole chunk, the first filler begins a new one, whose length says that it needs as many
#     fillers as the chunk has packets. So the number of fillers before `a1 33` tells what was
#     missing, and the update goes on from there. See `settle`.
#   - THE CHUNK A FILLER COMPLETES MUST NOT PASS THE CHECK. It has only 16 bits, and in the simulator a
#     wrong chunk that passes leaves the bootloader hanging. So `filler_for` tries the filler first.
#   - What that cannot put right, and a lost connection, ends the transfer: starting again is left to
#     the person. The bootloader waits 30 s for a chunk, gives up and restarts, 34 s in all on my
#     thermostat, and then wants the FIRST chunk.
#   - `a0 11` in answer to a chunk means it has started over and wants the first chunk, now, without
#     another `a0`.
#   - An `a0` does not end an update that broke off: the bootloader takes it for data. But something
#     answers `a0 11` all the same, so that answer is no proof. The first chunk is: if it is not taken,
#     say nothing until the bootloader has given up, and ask again. That is what lets a person who
#     runs this again at once get in.
#   - `a1 44` before the last chunk is not the end. It is the old firmware starting again.
KNOCK_GAP, KNOCKS = 4.0, 15
ANSWER_LIMIT = 3.0
FILLER_LIMIT = 0.5
SETTLES = 3                     # in a row, without one chunk taken in between
SILENCE = 35.0
BEGINNINGS = 3                  # times it may ask for the first chunk again


def chunk_crc(chunk):
    """The bootloader's check, over all but the length. 0 is a chunk it takes."""
    crc = 0xFFFF
    for b in chunk[2:]:
        crc ^= b << 8
        for _ in range(8):
            crc = (crc << 1 ^ 0x8005 if crc & 0x8000 else crc << 1) & 0xFFFF
    return crc


def filler_for(chunk):
    """A packet to complete `chunk` with that no loss of its last packets, or of any one, makes good."""
    packets = [chunk[k:k + 14].ljust(14, b"\0") for k in range(0, len(chunk), 14)]
    need = len(packets)
    left = [packets[:k] for k in range(1, need)] + [packets[:k] + packets[k + 1:] for k in range(1, need)]
    for salt in range(256):
        filler = (need * 14 - 2).to_bytes(2, "big") + bytes([salt]) * 12
        done = [b"".join(p + [filler] * (need - len(p)))[:len(chunk)] for p in left]
        if all(chunk_crc(c) for c in (*done, filler * need)):
            return filler
    raise RuntimeError("no filler fits this chunk")


async def flash_thermostat(client, enc_path, logfile, echo=None):
    """Send the thermostat's image, and get over lost packets and lost answers on this connection.

    Returns FINISHED (the bootloader said so), DELIVERED (every chunk was accepted and nothing more was
    said; the version decides), NO_ANSWER (it never entered update mode), LINK_LOST or STUCK.
    `echo(line)` gets every log line as well.
    """
    log_file = open(logfile, "w", buffering=1)
    t0 = time.time()

    def log(*a):
        # Silent once the run has ended: notifications keep arriving while the device reboots and the
        # callback is still registered, and writing to the closed log printed a traceback in the
        # middle of a SUCCESSFUL update, which reads exactly like a failure.
        if log_file.closed:
            return
        line = f"+{time.time() - t0:8.3f} " + " ".join(str(x) for x in a)
        log_file.write(line + "\n")
        if echo:
            echo(line)

    queue, arrived = [], asyncio.Event()

    def on_notify(_sender, data):
        b = bytes(data)
        log("RX", b.hex())
        queue.append(b)
        arrived.set()

    async def answer(limit, accept):
        """The next frame `accept` knows, within `limit` seconds in all; everything else is skipped."""
        end = time.time() + limit
        while True:
            while queue:
                b = queue.pop(0)
                if accept(b):
                    return b
            left = end - time.time()
            if left <= 0:
                return None
            arrived.clear()
            try:
                await asyncio.wait_for(arrived.wait(), left)
            except asyncio.TimeoutError:
                return None

    def entered(b):
        return b[:1] == b"\xa0"

    def verdict(b):                         # not `a1 11`, which is the radio's receipt for one packet
        return entered(b) or b[:2] in (b"\xa1\x22", b"\xa1\x33", b"\xa1\x44")

    async def write(data):
        await bounded(client.write_gatt_char(MCU_WRITE, data), STALL_STM8)

    async def knock():
        for _ in range(KNOCKS):
            queue.clear()
            await write(b"\xa0")
            if await answer(KNOCK_GAP, entered):
                await asyncio.sleep(2.0)                     # let answers to earlier ones arrive
                return True
        return False

    async def send(chunk):
        """(its answer or None, how many packets were handed over)."""
        queue.clear()                                        # this chunk's answer, not a stale one
        for sent, off in enumerate(range(0, len(chunk), 14)):
            try:
                await write(bytes([0xA1, sent]) + chunk[off:off + 14].ljust(14, b"\0"))
            except Exception as e:                           # noqa: BLE001  one write, or the link
                if isinstance(e, Stalled) or not client.is_connected:
                    raise
                log("WRITE REFUSED", e or type(e).__name__)
                return None, sent
        return await answer(ANSWER_LIMIT, verdict), packets(chunk)

    def packets(chunk):
        return -(-len(chunk) // 14)

    async def settle(index, sent):
        """The chunk to go on with after something was lost in chunk `index`. None: it cannot go on."""
        need = packets(chunks[index])                        # so many fillers make a whole one
        filler = filler_for(chunks[index])
        taken, fillers, reply = False, 0, None
        while True:
            if reply is None:
                if fillers == need:
                    return None
                await write(bytes([0xA1, fillers]) + filler)
                fillers += 1
                reply = await answer(FILLER_LIMIT if fillers < need else ANSWER_LIMIT, verdict)
            elif entered(reply):
                return 0
            elif reply[1] == 0x44:
                return len(chunks) if index == len(chunks) - 1 and sent == need else None
            elif reply[1] == 0x33:
                return index + (taken or (fillers == need and sent == need))
            else:                                            # late, so the fillers belong to a new chunk
                taken, fillers, reply = True, 0, None

    async def send_all():
        """How it ended, and why if that was not the end of the file. (None, why) if it never began."""
        index, refused, settles, begun, last_pct = 0, False, 0, 0, -1
        while index < len(chunks):
            name = f"chunk {index + 1} of {len(chunks)}"
            reply, sent = await send(chunks[index])
            log("CHUNK", index + 1, reply.hex() if reply else f"no answer, {sent} packets sent")
            if index == 0 and not begun and len(chunks) > 1 and (reply is None or reply[1] in (0x33, 0x44)):
                return None, "the thermostat did not take the first chunk"
            if reply is None:
                settles += 1
                at = await settle(index, sent) if settles <= SETTLES else None
                if at is None:
                    return "STUCK", f"no answer to {name}"
                log("GOING ON", at + 1)
                print(f"    no answer to {name}, going on from chunk {min(at + 1, len(chunks))}")
                settles = settles if at <= index else 0
                begun += at == 0 < index
                index, refused = at, False
            elif entered(reply):
                begun += 1
                print("    the thermostat wants the first chunk again")
                index, refused, last_pct = 0, False, -1
            elif reply[1] == 0x33:
                if refused:
                    return "STUCK", f"{name} was refused twice"
                refused = True
            elif reply[1] == 0x44:
                if index == len(chunks) - 1:
                    return "FINISHED", None
                return "STUCK", f"the thermostat restarted at {name}"
            else:
                index, refused, settles = index + 1, False, 0
                pct = index * 100 // len(chunks)
                if pct >= last_pct + 10:
                    print(f"    {pct}%")
                    last_pct = pct
            if begun >= BEGINNINGS:
                return "STUCK", f"the thermostat started over {begun} times"
        return "DELIVERED", None

    chunks = parse_chunks(binascii.unhexlify(open(enc_path).read().strip()))
    log("START", f"{len(chunks)} chunks from {enc_path}")
    try:
        await bounded(client.start_notify(MCU_NOTIFY, on_notify), STALL_PIN)
        await asyncio.sleep(1.0)
        try:
            ended, why = await send_all() if await knock() else ("NO_ANSWER", None)
            if ended is None:
                log("BUSY", why)
                print(f"    the thermostat is still busy with an update that broke off. Waiting {SILENCE:.0f} s ...")
                await asyncio.sleep(SILENCE)
                ended, why = await send_all() if await knock() else ("NO_ANSWER", None)
                ended = ended or "STUCK"
        except Exception as e:                               # noqa: BLE001  the link, or one write
            log("ERROR", e or type(e).__name__)
            gone = not isinstance(e, Stalled) and not client.is_connected
            ended = "LINK_LOST" if gone or isinstance(e, Stalled) else "STUCK"
            why = "the connection was lost" if gone else e or type(e).__name__
        log("RESULT", ended, why or "")
        if why:
            print(f"    {why}")
        return ended
    finally:
        log_file.close()


async def thermostat_version(client, limit=90.0):
    """The version the thermostat's application reports (cmd 0x00), or None if it has not answered.

    THE RADIO IS NOT TOUCHED UNTIL THIS ANSWERS. After its update the thermostat restarts, and its
    start-up sends the radio a boot announce. An eQ-3 radio acts on that announce, and when it lands in
    the middle of the radio's own transfer the radio does not switch to the new image: on the bench it
    reported the check as passed and kept running its old one `[manually verified]`, and owners saw
    the check fail outright (issue #9). The application answers only after it has sent the announce
    (`[inferred]` from the start-up order, and seen once: announce at 4.6 s, answer at 10.3 s), so
    waiting for the answer keeps the two apart. The web page waits the same way.

    The limit is the start-up's: the thermostat busy-waits for the valve motor before it services its
    serial line, which takes up to about a minute.

    The answer is `01 <version> 00 00 <11-byte serial>`. A mod command's reply is also fifteen bytes
    starting `01`, so the two zero bytes are what tell this one apart.
    """
    got, ver = asyncio.Event(), [None]

    def on_reply(_sender, value):
        v = bytes(value)
        if len(v) >= 15 and v[0] == 0x01 and v[2] == 0 and v[3] == 0:
            ver[0] = v[1]
            got.set()

    await bounded(client.start_notify(MCU_NOTIFY, on_reply), STALL_STM8)
    try:
        end = time.monotonic() + limit
        while time.monotonic() < end and not got.is_set():
            await bounded(client.write_gatt_char(MCU_WRITE, bytes([0x00])), STALL_STM8)
            try:
                await asyncio.wait_for(got.wait(), 2.0)
            except asyncio.TimeoutError:
                pass
    finally:
        try:
            await bounded(client.stop_notify(MCU_NOTIFY), STALL_STM8, limit=3.0)
        except Exception:                                    # noqa: BLE001
            pass
    return ver[0]


# ---------------------------------------------------------------- the radio ----
def _bitrev(value, width):
    out = 0
    for i in range(width):
        if value & (1 << i):
            out |= 1 << (width - 1 - i)
    return out


def crc32_wiced(data):
    """Broadcom WICED CRC32 (poly 0x04C11DB7, bit-reversed in and out)."""
    crc = 0xFFFFFFFF
    for byte in data:
        crc ^= _bitrev(byte, 8) << 24
        for _ in range(8):
            crc = ((crc << 1) ^ 0x04C11DB7) & 0xFFFFFFFF if crc & 0x80000000 else (crc << 1) & 0xFFFFFFFF
    return _bitrev(crc, 32) ^ 0xFFFFFFFF


async def flash_radio(client, bin_path):
    """Send the radio's image over WICED OTA. True, False, or None when the link died at the verify.

    None is the honest answer, not a shrug: the chip applies the image and reboots at the verify step,
    so the connection dies before any status can come back. That is what a transfer that WORKED looks
    like, and it is also what a silent non-take looks like. Only comparing the bytes afterwards
    separates them, which needs a tool an owner does not have.
    """
    data = open(bin_path, "rb").read()
    crc = crc32_wiced(data)
    print(f"    {len(data)} bytes, CRC32 0x{crc:08X}")

    arrived, status = asyncio.Event(), [None]

    def on_notify(_sender, value):
        status[0] = value[0]
        arrived.set()

    async def send(payload, timeout=10.0):
        arrived.clear()
        status[0] = None
        await bounded(client.write_gatt_char(OTA_CONTROL, payload), STALL_RADIO)
        try:
            await asyncio.wait_for(arrived.wait(), timeout)
        except asyncio.TimeoutError:
            return 255
        return status[0]

    await bounded(client.start_notify(OTA_CONTROL, on_notify), STALL_PIN)
    await asyncio.sleep(1.0)

    s = await send(struct.pack("<BH", 1, len(data)))
    if s != 0:
        print(f"    FAILED to prepare: {WS_STATUS.get(s, s)}")
        return False
    s = await send(struct.pack("<B", 2))
    if s != 0:
        print(f"    FAILED to start: {WS_STATUS.get(s, s)}")
        return False

    off, last_pct = 0, -1
    while off < len(data):
        end = min(off + 20, len(data))
        await bounded(client.write_gatt_char(OTA_DATA, data[off:end], response=True), STALL_RADIO)
        off = end
        pct = off * 100 // len(data)
        if pct >= last_pct + 10:
            print(f"    {pct}%")
            last_pct = pct

    try:
        s = await send(struct.pack("<BI", 3, crc), timeout=30.0)
    except Exception as e:                                   # noqa: BLE001  a drop here is expected
        print(f"    the link dropped at the verify step ({type(e).__name__}) -- that is the radio "
              f"applying the image and restarting, which is the normal ending")
        return None
    try:                                                     # the radio may already be restarting
        await bounded(client.stop_notify(OTA_CONTROL), STALL_RADIO, limit=3.0)
    except Exception:                                        # noqa: BLE001
        pass
    if s == 0:
        return True
    print(f"    Failed: {WS_STATUS.get(s, f'unknown status {s}')}")
    return False


async def radio_running(spec, adapter=None, settle=10.0):
    """Which image the radio runs, as "major.minor", read on a NEW connection; None if unreadable.

    This, and not the transfer's own status, is what says the radio took its image: a radio that
    reported the check as passed has been seen still running its old one (see thermostat_version).
    The radio restarts to apply an image, so the read waits `settle` seconds and reconnects.
    """
    await asyncio.sleep(settle)
    try:
        client = await connect(spec, adapter=adapter, timeout=20)
    except ConnectFailed:
        return None
    try:
        raw = bytes(await bounded(client.read_gatt_char(APP_INFO), STALL_RADIO))
        return f"{raw[2]}.{raw[3]}" if len(raw) >= 4 else None
    except Exception:                                        # noqa: BLE001
        return None
    finally:
        try:
            await client.disconnect()
        except Exception:                                    # noqa: BLE001
            pass


# ---------------------------------------------------------------- doing it ----
async def main():
    ap = argparse.ArgumentParser(description="Update an eQ-3 CC-RT-BLE thermostat, both chips.")
    ap.add_argument("device", nargs="?", help="UUID (macOS), MAC (Linux), or a saved name")
    ap.add_argument("--release", help="version to install (default: the newest of ours)")
    ap.add_argument("--adapter", default=None, help="Linux Bluetooth adapter, e.g. hci0")
    ap.add_argument("--list", action="store_true", help="list the thermostats in range and stop")
    ap.add_argument("--versions", action="store_true", help="list the releases on offer and stop")
    ap.add_argument("--log", default=None, help="where to write the thermostat transfer log")
    args = ap.parse_args()

    if args.list:
        print("scanning for 15 s ...")
        found = await find_all(args.adapter)
        if not found:
            # AN EMPTY SCAN IS WEAK EVIDENCE, especially on macOS, which receives roughly a tenth of
            # the adverts a Linux computer does. Measured here: one 15 s scan found nothing and the
            # next two found the thermostat immediately, with nothing touched in between. Saying
            # "not found" without saying "scan again" sends people to look for a fault there is not.
            print("  nothing found -- but try again before believing it. A scan misses adverts,\n"
                  "  macOS especially, so an empty one often just means bad luck.\n"
                  "  If it stays empty: press a button on the thermostat to wake it, check it has\n"
                  "  batteries, and make sure nothing else is already connected to it.")
            return 1
        for dev, name in found:
            print(f"  {dev.address}   {name}")
        print(f"\nUse one of those addresses, or save it as a name in {ALIAS_PATH}:")
        print('  { "landing": "%s" }' % found[0][0].address)
        return 0

    releases = load_catalogue()
    if args.versions:
        for r in releases:
            print(f"  {r['version']:5}  {'ours ' if r.get('mod') else 'stock'}")
        return 0
    if not args.device:
        ap.error("name a thermostat, or use --list to find one")

    rel = pick(releases, args.release)
    stm8_img, radio_img = image(rel["stm8"]), image(rel["radio"])
    log = args.log or os.path.join(tempfile.gettempdir(),
                                   f"eq3-update-{rel['version']}-{int(time.time())}.log")

    print(f"release {rel['version']}" + ("  (ours)" if rel.get("mod") else "  (stock eQ-3)"))
    if rel.get("note"):
        print(f"  {rel['note']}")

    # ONE CONNECTION CARRIES BOTH TRANSFERS, and the order is fixed by which chip is which.
    #
    # The radio IS this link, so flashing it ends the connection -- nothing can be scheduled after
    # it, and thermostat-then-radio is the only order there is. The thermostat's transfer, by
    # contrast, cannot disturb the radio at all: measured, a full 236-chunk one logs zero disconnects
    # and ends on the bootloader's acknowledgement. So reconnecting in between would be inventing
    # work.
    print(f"\nconnecting to {args.device} ...")
    client = await connect(args.device, adapter=args.adapter, timeout=20)
    try:
        print(f"\n1/2 thermostat: {rel['stm8']['file']}  ({rel['stm8']['bytes']} bytes)")
        verdict = await flash_thermostat(client, stm8_img, log)
        print(f"    ended: {verdict}")
        # TWO GATES BEFORE THE RADIO. The first is the bootloader's own word: `TOOK_IT` is how the
        # transfer ended. The second is the restarted application answering with the version just
        # installed -- thermostat_version says why the radio must not start before that.
        if verdict not in TOOK_IT:
            print(f"\nthe thermostat did not take its image, so the radio was not updated.\n{GO_ON}\n"
                  f"Details: {log}")
            return 1

        # Drop the transfer's reply subscription; thermostat_version opens its own.
        try:
            await bounded(client.stop_notify(MCU_NOTIFY), STALL_RADIO, limit=3.0)
        except Exception:                                    # noqa: BLE001
            pass

        print("    waiting for the thermostat to restart (up to a minute or so) ...")
        seen, want = await thermostat_version(client), rel["stm8"]["expect"]
        if seen != want:
            what = ("did not come back after its update" if seen is None
                    else f"reports version {seen}, not {want}")
            print(f"\nthe thermostat {what}, so the radio was not updated.\n{GO_ON}")
            return 1
        print("    thermostat restarted and confirmed")

        print(f"\n2/2 radio: {rel['radio']['file']}  ({rel['radio']['bytes']} bytes)  ~2 minutes")
        if await flash_radio(client, radio_img) is False:
            print("\nthe radio refused its image and still runs its old one. The thermostat half is "
                  "done; run this again to finish.")
            return 1
    except Stalled as e:
        print(f"\nSTOPPED: {e}\nDetails: {log}")
        return 1
    finally:
        # The radio reboots into its new image at the verify step, so the link is usually gone
        # already and this raises. That is the ordinary ending, not an error.
        try:
            await client.disconnect()
        except Exception:                                    # noqa: BLE001
            pass

    print("\nchecking which image the radio runs now ...")
    running, want = await radio_running(args.device, args.adapter), rel["radio"]["expect"]
    if running != want:
        print(f"\nthe radio runs {running or 'an image this could not read'}, not {want}: it did not "
              f"take its image. The thermostat half is done; run this again to finish.")
        return 1

    print(f"\nDONE -- {args.device} is on {rel['version']}, both chips.")
    if rel.get("mod"):
        print("Set the date to finish: the thermostat does nothing until you do, from the web page "
              "or from eQ-3's app.")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
