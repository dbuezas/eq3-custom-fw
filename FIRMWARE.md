# Firmware image format

What is inside the firmware files in `webapp/public/firmware/`, down to the byte: how the
thermostat-chip image is framed, encrypted and laid out, and how to build a modified one that the
thermostat's bootloader accepts. [`PROTOCOL.md`](PROTOCOL.md) covers talking to a running
thermostat; this covers what gets installed on it.

The tools that implement everything here are in [`python-scripts/`](python-scripts/):
`firmware_crypto.py` (decrypt, encrypt) and `firmware_image.py` (verify, inspect, flatten, patch).
Every claim below is checked by them against all nine images in the catalogue.

| part             | what                                                                                    |
|------------------|-----------------------------------------------------------------------------------------|
| Thermostat chip  | STM8L052C6: 32 KiB flash at `0x8000`–`0xffff`, 2 KiB RAM, 256 B data EEPROM at `0x1000` |
| Radio            | Broadcom BCM20736 (WICED)                                                               |
| Thermostat image | `stm8-<version>.enc` — encrypted, installed by the chip's resident bootloader           |
| Radio image      | `radio-<version>.bin` — not encrypted, installed over WICED OTA                         |

## 1. The `.enc` file

Hex text with no line breaks (eQ-3's files in upper case, this project's in lower case). Decoded,
it is a sequence of frames:

```
<N: 2 bytes, big-endian> <N-2 bytes of ciphertext> <CRC: 2 bytes, big-endian>
```

- Every frame carries 144 bytes of ciphertext (9 AES blocks) except the last, which carries the
  remainder (a multiple of 16; 128 in 1.48).
- The CRC is **CRC-16/CMS** over that frame's ciphertext: poly `0x8005`, init `0xffff`, no
  reflection, xorout `0`.
- The bootloader checks a frame's CRC before it decrypts it, and does not advance its decryption
  on a rejected frame, so a rejected frame can simply be sent again. `flash.py` sends one frame per
  chunk; the packets and verdicts are in PROTOCOL.md §5.7.

Because the CRC covers ciphertext, frames can be checked without the key.

## 2. Encryption

The ciphertext of all frames, concatenated, is **one AES-256-CBC chain** — it does not restart per
frame.

```
key  ad8e21f4150398dca5b175e56792b140dc8a06a873d506859f8aec7fb0da9be6
IV   32b8e72f89085b2a6a8bcdf7057696ac
```

Both are the same for every image: eQ-3's 1.05–1.48 and this project's 2.00–2.02. Both are stored
in plain in the thermostat chip's resident bootloader — key at `0x8f9a`, IV at `0x8fec` — which is
protected against read-out over the debug interface but can be read by the running application
(§8). The key was first read from the chip's RAM while the bootloader was decrypting an ordinary
update; the AES-256 key schedule and both S-boxes sit in RAM during the decrypt.

With the right key, every image decrypts to a stream that starts the same way (§3), whatever the
version. That is a check that needs no knowledge of the IV beyond its first block.

CBC with a fixed key and IV is deterministic, so decrypting and re-encrypting an unchanged image
reproduces eQ-3's file byte for byte (`firmware_crypto.py selftest`).

## 3. The decrypted image: an operation stream

A decrypted image is not a picture of flash. It is a short program for the bootloader, cut into
the same 144-byte frames as the file:

```
98 fe 87 39   <operations ...>   30   <filler to the end of the frame>
```

Every frame starts with `98 fe 87 39`. After the `30`, the rest of the frame is ignored. Most
frames end exactly at the `30`; where room is left, eQ-3 pads with the start of one fixed byte
string (`d2 72 00 e5 53 5b …`), this project's 2.x images with a line of text continued from frame
to frame. The operations (all numbers big-endian):

| op   | bytes                                        | meaning                                                          |
|------|----------------------------------------------|------------------------------------------------------------------|
| `32` | `32 <address: 4> <length: 2> <data: length>` | write data to flash                                              |
| `33` | `33 <address: 4>`                            | program the 128-byte flash block at address                      |
| `31` | `31 <address: 4> <count: 2>`                 | fill `count` 128-byte blocks with `0xff`                         |
| `34` | `34`                                         | end of image — once, in the last frame; nothing after it is read |
| `30` | `30`                                         | end of this frame                                                |

Rules every image follows:

- **A write never crosses a 128-byte flash block.** It runs to the block boundary; a `33` then
  programs the finished block and the next `32` continues. So `length` is usually the distance to
  the next boundary, not a fixed size.
- **Operations do not care about frame boundaries** beyond ending each frame with `30`: a frame
  can hold several operations, and where the frames are cut is up to the encoder.
- **The first operation of every image** is `32 00 00 91 00 00 80` — write 128 bytes at
  `0x9100`, the image's vector table — and its data starts with the reset vector
  `82 00 <start-up address>`.

Frame 193 of 1.48 (counting from 0), as an example (`…` = data):

```
98 fe 87 39                                  frame start
32 00 00 ec 27 00 59  05 c7 50 05 … cd ef d5  write 0x59 bytes at 0xec27, up to the block at 0xec80
33 00 00 ec 00                               program block 0xec00
32 00 00 ec 80 00 1f  7b 03 cd ef … ce 00     write 0x1f bytes at 0xec80
30                                           end of frame
```

The next frame carries on at `0xec9f`.

How the bootloader carries the operations out (from its code, §8) explains the rules:

- `32` copies its data into a 128-byte **RAM buffer**, at `address & 0x7f`. Only the low seven
  bits of its address are used; a write that would run past the end of the buffer is skipped.
- `33` programs that buffer into the flash block at its address. The buffer is not cleared
  afterwards, so a block that the `32`s do not fill completely keeps bytes from the previous one.
- `31` programs `count` blocks with `0xff` explicitly (erased STM8 flash reads `0x00`, not
  `0xff`).
- `34` makes the bootloader report the update complete and restart the chip.
- Each `30` makes it accept the frame and ask for the next one.

## 4. Flash layout

| range             | contents                                                                |
|-------------------|-------------------------------------------------------------------------|
| `0x8000`–`0x807f` | the bootloader's vector table (§8)                                      |
| `0x8080`–`0x90ff` | the resident bootloader (§8): key, IV, decrypt and flash routines       |
| `0x9100`–`0x917f` | the image's vector table: 32 × `82 00 <address>` (`82` = STM8 `int`)    |
| `0x9180`–…        | the application                                                         |
| … –`0xfffd`       | unused flash, either written as `0xff` by the image or filled by a `31` |
| `0xfffe`–`0xffff` | image CRC (§5)                                                          |

No image writes `0x8000`–`0x90ff`.

The images in the catalogue:

| image     | frames | writes | programs | fills | written                      | filled with `0xff` | reset → | image CRC |
|-----------|-------:|-------:|---------:|------:|------------------------------|--------------------|---------|-----------|
| stm8-1.05 |    228 |    417 |      215 |     1 | 0x9100–0xfbff, 0xff80–0xffff | 0xfc00–0xff7f      | 0xf927  | 4baf      |
| stm8-1.06 |    225 |    411 |      212 |     1 | 0x9100–0xfa7f, 0xff80–0xffff | 0xfa80–0xff7f      | 0xf7d9  | a443      |
| stm8-1.10 |    224 |    409 |      211 |     1 | 0x9100–0xf9ff, 0xff80–0xffff | 0xfa00–0xff7f      | 0xf764  | 727e      |
| stm8-1.20 |    224 |    409 |      211 |     1 | 0x9100–0xf9ff, 0xff80–0xffff | 0xfa00–0xff7f      | 0xf7a8  | 6e2e      |
| stm8-1.46 |    230 |    421 |      217 |     1 | 0x9100–0xfcff, 0xff80–0xffff | 0xfd00–0xff7f      | 0xfa5e  | dafe      |
| stm8-1.48 |    230 |    421 |      217 |     1 | 0x9100–0xfcff, 0xff80–0xffff | 0xfd00–0xff7f      | 0xfa6d  | 497d      |
| stm8-2.00 |    236 |    430 |      222 |     0 | 0x9100–0xffff                | —                  | 0xa77b  | 4ae0      |
| stm8-2.01 |    236 |    430 |      222 |     0 | 0x9100–0xffff                | —                  | 0xa79d  | caa3      |
| stm8-2.02 |    236 |    430 |      222 |     0 | 0x9100–0xffff                | —                  | 0xa79d  | 8899      |

"reset →" is the start-up code (`ldw X,#$07ff ; ldw SP,X`) that the reset vector points to.

`firmware_image.py flatten` turns an image into a 32 KiB file of the flash it produces, base
`0x8000`, for a disassembler. The bootloader region `0x8000`–`0x90ff` is not in any image and
shows as `0xff`; that is a placeholder, not what the chip holds.

## 5. The image CRC

The last two bytes of flash hold **CRC-16/CMS** — the same algorithm as the frame CRC — over

```
0x9100–0xfffd
```

with bytes the image does not write counted as `0xff`, stored big-endian at `0xfffe`. The
application never reads it; it is there for the bootloader. It matches all nine images in §4.

**The bootloader enforces it — at start-up, not during the update** (§8). An image with a wrong
image CRC is installed and acknowledged as complete, and the thermostat then stays in the
bootloader instead of starting it. `firmware_image.py patch` always recomputes the CRC.

## 6. Building a modified image

The safest change keeps the stream exactly as shipped and changes data bytes in place:

1. Decrypt; parse the operations; find the stream offset of each flash byte a `32` writes.
2. Change bytes. Only bytes that some `32` writes can change in place — `0xff` the image writes
   is room for new code; flash that is only filled by `31`, or never touched, cannot be reached
   this way.
3. Recompute the image CRC and write it into the stream at `0xfffe`.
4. Encrypt with the key and IV (§2) and recompute every frame CRC (§1).

```sh
python3 firmware_image.py info  stm8-1.48.enc          # what is written where; room for new code
python3 firmware_image.py patch stm8-1.48.enc out.enc 0xdc22:cdab1d:cdff80 -f more.patch
```

Each patch names the bytes it expects to replace (`ADDRESS:OLD:NEW`, hex), so a patch made for one
version refuses to land on another. `patch` decrypts its own output again and checks it before it
reports success.

Larger changes — new writes, new frames, a relinked application — are possible in principle
(the 2.x images write the whole of `0x9100`–`0xffff`), but need an encoder that follows the rules
in §3. `patch` does not do that.

**What a modified image risks.** It is installed by the same bootloader as eQ-3's, and that
bootloader lives in flash no image writes, so a thermostat can be put back with
`flash.py <device> --release 1.48` (or any release) even after an image that does not start.

**What it does not protect against: an image that starts but cannot take an update.** The
bootloader hands over to any image whose image CRC is right, and from then on it only gets control
back when the application jumps to it on `A0` (§8). An image that hangs, breaks the Bluetooth
link, or no longer handles `A0` cannot be replaced over the air, and such a thermostat is tricky
to recover:

- At reset the bootloader looks at nothing but its reset-cause flags and one input pin (§8).
  Neither offers a way in: the flags are only ever cleared by the application, and the pin only
  delays the start.
- Power cycles and resets do not help: every reset either sets a flag or keeps the old ones, so
  the bootloader starts the same image again.
- The only way back is the debug interface (SWIM), and with read-out protection on, that means a
  mass erase — which takes the bootloader, and with it eQ-3's update path, along.

Keep the `A0` path working in every modified image, and try changes on a unit you can afford to
open.

A modified image with correct frame and image CRCs is accepted and started like eQ-3's own: an
image of 1.48 with 51 bytes patched has been installed this way, boots, and runs (§8).

## 7. The radio image

`radio-*.bin` is not encrypted. It is a WICED sparse RAM patch: a sequence of records
`<type: 1> <length: 2, little-endian> <data>` tiling the file exactly. Type `0x0a` writes
`<address: 4, little-endian> <bytes>` into the BCM20736's RAM (`0x0020xxxx`) — the ROM's patch
table and the patch code itself; the small records at the start are WICED configuration (Bluetooth
address, UART and clock settings); `0xfe` ends the file. The code is ARM Thumb-2 (Cortex-M3);
calls to low addresses go into the chip's ROM.

`flash.py` installs it over the radio's WICED OTA service and checks it with a CRC-32 (poly
`0x04c11db7`, reflected, as WICED uses).

This project's 2.x radio images are eQ-3's 1.48 radio image with about forty small edits — mostly
call targets and pointers redirected — and roughly 9 KiB of new code and data appended.

## 8. The bootloader

The thermostat chip's resident bootloader (`0x8000`–`0x90ff`) is what installs an image. Read-out
protection keeps it from the debug interface but not from the running application, which is how it
was dumped (over BLE, from a thermostat running 1.48). What follows is from that dump and from
behaviour measured over BLE; the wire protocol — `A0` to enter it, `A1` packets, the verdicts — is
in PROTOCOL.md §5.7. Besides the key and IV (§2), the bootloader area holds the thermostat's serial
number, which the application reads from there, so it differs between thermostats.

### Start-up

On the chip, `0x8000`–`0x807f` is the bootloader's vector table, not the image's: reset goes to the
bootloader (`0x8e95`), and entry *n* is `int 0x9100+4n` — a jump through the image's vector table
(§4). Every interrupt passes through both tables, and every reset starts in the bootloader:

1. If the chip's reset-cause flags (`RST_SR`, `0x50b1`) are all clear, go to update mode. They are
   clear only when the application jumps in: its `A0` handler clears them and calls the reset
   vector. The flags are sticky and nothing else clears them — not the bootloader, not the rest
   of the application — so a real reset (power-on, watchdog, illegal opcode, the reset after an
   update) sets one, and a reset through the NRST pin keeps the ones already set. Measured on a
   running thermostat after an update: `RST_SR` = `0x02` (watchdog).
2. Otherwise run CRC-16/CMS over `0x9100`–`0xffff`: the image's vector table, the application and
   the image CRC itself (§5). A remainder of zero means the image is intact; the bootloader then
   starts it through its reset vector at `0x9100`.
3. If not, show `UPd` and wait for an `A0` from the radio. Then go to update mode.

If an input pin, PC4, is low at reset, it instead lights the display, waits for the pin to go
high, and restarts through the watchdog. This is not a way into update mode: nothing but a jump
from the application or a wrong image CRC gets there.

### Update mode

1. Load the IV, expand the AES key, and send `FD CB` to the radio; the phone then receives
   `a0 11`.
2. Receive one frame (§1) from the radio, and the padding up to the end of its last 14-byte BLE
   packet. Waiting for a frame has a timeout of about 30 s (the RTC wake-up timer: 30 ticks of
   its 1 Hz clock from the 32.768 kHz crystal, restarted for every frame). If it runs out, the
   bootloader blanks the display and lets the watchdog reset the chip — a real reset, so step 2
   of start-up follows.
3. Check the frame CRC. Wrong: send `FD 33` (the phone sees `a1 33`), keep the decryption state
   and receive the frame again (§1).
4. If the ciphertext length is not a multiple of 16, receive the next frame without answering.
5. Decrypt the frame, continuing the CBC chain. If it does not start with `98 fe 87 39`, start over
   from step 1 — IV reloaded, `FD CB` sent — so the next frame expected is the image's first.
6. Carry out the operations (§3). `30` sends `FD 22` (the phone sees `a1 22`): back to step 2.
   `34` sends `FD A1` (the phone sees `a1 44`) and restarts the chip through the watchdog.

While it works, a three-segment animation runs on the display; it lives in RAM (`$0c`). The
bootloader never unlocks the data EEPROM, and keeps nothing across a reset.

Before `FD 22` and `FD 33` it also sends one bare byte, the number of frames accepted so far. It
is not inside a frame, and the radio ignores it.

### What this means in practice

**A wrong image CRC does not brick a thermostat.** Measured with an image that differed from a
working one in its two CRC bytes only: the update went through to `a1 44` with the same verdicts as
a correct one — the image CRC is not checked during the update — and after the restart the
display showed `UPd` and the thermostat answered no ordinary command. It still answered `A0`
(`a0 11`) and took a full update; sending a correct image brought it back, answering normally
about a minute later, with no button press or power cycle.

**An interrupted update** leaves an image that fails the start-up check, so the thermostat stays
in `UPd` until a complete image is sent.

**A frame sent out of order** — skipped, or repeated after it was accepted — decrypts to the
wrong magic and silently restarts the decryption from the IV. Every frame after it is then
rejected or misread until the image is sent again from the start. Resend only a frame that got
`a1 33`.

**After a completed update** the thermostat restarts into the new application by itself. It
shows `InS` and runs the motor fully back (opening the valve) before the application answers BLE,
so the first minute or two after `a1 44` gets no reply to ordinary commands; that is not a failed
update.

PROTOCOL.md §5.7 records that the bootloader counts how often it is entered and treats the fourth
entry differently. The bootloader of 1.48 keeps no such count: the only counter is the display
animation, which does not survive a reset. If such behaviour exists, it is in the radio or the
phone app.
