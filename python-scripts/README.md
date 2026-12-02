# The scripts

Two programs that touch a thermostat, and two that only work on files. `flash.py` installs firmware
over Bluetooth; `ble_chip_via_uart.py` gets Bluetooth working again when it has stopped.
`firmware_crypto.py` and `firmware_image.py` open, inspect and patch the thermostat's firmware image
on your computer, with no device involved. Most people only ever need the first, and most people do
not need any — the [web page](https://dbuezas.github.io/eq3-custom-fw/) does the same install with
nothing to set up.

Reach for these when the page cannot help: no Chrome, no Bluetooth in the browser, a machine with no
screen, several thermostats to do in a row, or a radio that no longer answers at all.

## Setting up

```sh
pip install -r requirements.txt
```

Python 3.9 or newer. On Linux you may need to be in the `dialout` group to use a serial adapter —
log out and back in after adding yourself.

## `flash.py` — install firmware

```sh
python3 flash.py --list                    # which thermostats are in range
python3 flash.py <device>                  # install the newest version
python3 flash.py <device> --versions       # what is on offer
python3 flash.py <device> --release 1.48   # go back to an original eQ-3 version
```

`<device>` is whatever `--list` prints for that thermostat: a UUID on macOS, a MAC address on Linux.
You can save a name for one in `~/.config/eq3-firmware-mod/devices.json` and use that instead.

**It does both chips, in one connection, in the right order, and there is no option to do one.** A
thermostat is two processors that have to agree about what they say to each other, so a version means
both images or neither. Between the two it waits for the thermostat's own bootloader to confirm it
took the image, and stops without touching the radio if it did not.

A few minutes is normal. **The connection dropping at the very end is success, not failure** — the
radio applies its image and restarts, which kills the link it was being flashed over.

**Turn the thermostat's PIN off first**, in its Bluetooth menu. A thermostat that asks for a PIN
does not let this script in, and the script stops after ten seconds saying so. Any stop is safe to
retry: a half-sent update leaves the thermostat's bootloader and the radio's old image in place.

Afterwards the thermostat asks for the date and does nothing until it has one. Set it from the page,
from eQ-3's own app, or from Home Assistant. That is normal.

## `ble_chip_via_uart.py` — when Bluetooth stops answering

**Try this first.** Take the batteries out, put them back, then hold **BOOST** on the main screen
until it reacts. Bluetooth can be switched off on the thermostat itself, and that button turns it
back on. It costs a minute and no tools.

If the radio is still silent, this script talks to it down a wire instead. You need the case open and
a USB-to-serial adapter on the board's **PRG2** header:

| PRG2 pin | what it is | connect to |
|---|---|---|
| 1 | 3.3V | **nothing** |
| 2 | GND | adapter GND |
| 3 | radio RX | adapter **TX** |
| 4 | radio TX | adapter **RX** |
| 5 | VCC | **nothing** |

Hold the board so the `PRG2` text reads the right way up; pin 1 is then on the left. 115200 baud,
8N1. **Do not wire pins 1 or 5** — the batteries power the board. An ST-Link on the SWIM header may
stay connected.

```sh
python3 ble_chip_via_uart.py recover -p /dev/ttyUSB0
```

**Nothing needs doing at the thermostat while it connects** — no battery pull, no power cycle. The
script calls the chip's boot ROM until it answers.

`recover` first saves the radio's whole memory to `eeprom_backup_<date>-<time>.bin`, then writes
into the slot the chip is *not* running and checks every byte before switching to it, so a write that fails halfway leaves the chip booting what it had. Then unplug the wires,
power-cycle the thermostat so the radio boots the new image, close the case, and `flash.py <device>`
finishes the job over Bluetooth as normal. **Unplug the adapter before that power cycle**: while it is
attached the radio stays in its boot ROM and never starts an image, so it looks as dark as before.

The image it installs is built to be found: it advertises twice a second, and it advertises even if
Bluetooth was switched off on the thermostat. It is meant to be replaced — run `flash.py` as soon as
the radio answers.

### When the script says the boot ROM never answered

A radio image that crashes at start-up never switches on the serial port, so the script calls into
silence. The chip can still be reached: its boot ROM reads a header from the radio's own memory chip
at power-on, and **if that read fails it starts no firmware at all and waits on the serial port**.
You make the read fail by holding one pad at ground for the moment of a reset. This recovered a
radio whose image crashed before its serial port started.

- **The pad is pin 22 of the radio module (BTM1), its SDA line.** Hold the board so the silkscreen
  dot beside the module is top-left: that corner is pin 1. The pins run down the left side (1–12),
  then left to right along the bottom (13–22). Pin 22 is the **last pad on the right of the bottom
  row**, next to the corner pad. It has no trace or via, so you touch it at the module's edge with
  a sewing needle.
- **Wire the needle to ground (PRG2 pin 2).** Ground is safe here even if the needle slips: the
  pads beside it are pin 21 (the same bus, which only ever pulls low) and pin 23 (ground).
- **Reset the radio** by touching test pad **J2** (back of the board, one of the four gold pads
  beside the `TA2` label) to ground for a moment, or by pulling the batteries.

Then:

1. Start the script first; it waits up to five minutes for the ROM: `python3 ble_chip_via_uart.py recover -p <port>`.
2. Press the needle on pin 22, reset the radio, keep the needle there for two seconds.
3. When the script says the ROM answered, **lift the needle**. It waits until the memory chip reads
   again, saves a backup of all of it, and only then writes.

**Do everything in ONE run of the script.** Every run starts by calling the ROM with a reset
command, and in this state that reset can reboot the radio into the crashed image, so a second run
means the needle again. That is why `recover` saves its own backup rather than asking for `dump`
first.

**Do not use isopropanol near the module.** It carries flux under the module and makes SDA leak to
ground while it dries: reads then return zeros for minutes at a time. If that has happened, the
script keeps retrying and continues once the board is dry.

`python3 ble_chip_via_uart.py --help` lists the rest. **`flash` overwrites the whole chip including
its Bluetooth address**, so use it only to restore a dump from that same thermostat; `flash-fw`
writes only firmware and leaves the identity alone.

## `firmware_crypto.py` and `firmware_image.py` — working on the thermostat image

These never touch a thermostat; they transform and check files. Use them to see what an image
contains, to disassemble it, or to make a small change and get a valid image back.

```sh
python3 firmware_crypto.py decrypt  stm8-1.48.enc stm8-1.48.stream.bin  # .enc -> decrypted stream
python3 firmware_crypto.py encrypt  stm8-1.48.stream.bin out.enc        # and back
python3 firmware_crypto.py selftest ../webapp/public/firmware           # every stm8-*.enc decrypts and round-trips

python3 firmware_image.py verify  ../webapp/public/firmware/stm8-*.enc  # intact? frame CRCs, stream, image CRC
python3 firmware_image.py info    stm8-1.48.enc                         # what it writes where, room for patches
python3 firmware_image.py flatten stm8-1.48.enc flash-1.48.bin          # 32 KiB flash image at 0x8000
python3 firmware_image.py patch   stm8-1.48.enc my.enc 0xdc22:cdab1d:cdff80 -f more.patch
python3 firmware_image.py selftest ../webapp/public/firmware            # every image, and every rule
```

A decrypted image is not a picture of flash but a short program for the thermostat's bootloader;
`flatten` runs it the way the bootloader does. `patch` changes bytes in place, names the bytes it
expects to replace so a patch cannot land on the wrong version, and fixes the image CRC the
bootloader checks at start-up. A patched image can be replaced with `flash.py <device> --release
1.48` like any other — as long as it still starts and still takes updates.

The format is in [`FIRMWARE.md`](../FIRMWARE.md); the details of each script are at the top of its
file. Both need Python 3.10+ and `pycryptodome` (also declared inline, so `uv run` works with
nothing installed). Unlike the rest of this repository, these two files are public domain (CC0 1.0).

## If something goes wrong

**A failed transfer is not a dead device.** Both scripts check before they switch over, so a transfer
that stops leaves the old firmware in place. Run it again.

The thermostat's own bootloader lives in a part of its memory that an update never touches, so an
interrupted thermostat update still leaves a device that can be updated again — over the air, with no
case opening.

Each script's file starts with a long comment covering the details, the traps and the measured
numbers. That is the reference; this page is the tour.
