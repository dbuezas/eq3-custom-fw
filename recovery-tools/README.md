# Recovery tools

Most people need none of these: the [web page](https://dbuezas.github.io/eq3-custom-fw/) installs the
same firmware with nothing to set up. Use them when the page cannot help: no Chrome, no Bluetooth in
the browser, a machine with no screen, several thermostats in a row, a PIN you don't have, or a radio
that no longer answers.

| script | for |
|---|---|
| [`flash.py`](#flashpy--install-firmware) | installing firmware |
| [`ble_chip_via_uart.py`](#ble_chip_via_uartpy--when-bluetooth-stops-answering) | a radio that no longer answers, over a wire |
| [`rescue_radio_over_ble.py`](#rescue_radio_over_blepy--when-bluetooth-answers-but-asks-for-a-pin-you-cant-provide) | a stock radio that asks for a PIN you don't have, over the air |

## Setting up

```sh
pip install -r requirements.txt
```

Python 3.9 or newer. On Linux, a serial adapter may need you in the `dialout` group; log out and back
in after adding yourself.

## `flash.py` — install firmware

```sh
python3 flash.py --list                    # which thermostats are in range
python3 flash.py <device>                  # install the newest version
python3 flash.py <device> --versions       # what is on offer
python3 flash.py <device> --release 1.48   # go back to an original eQ-3 version
```

`<device>` is what `--list` prints for that thermostat: a UUID on macOS, a MAC address on Linux. You
can give it a name in `~/.config/eq3-firmware-mod/devices.json` and use that instead.

**It always installs both chips, in one connection and in the right order.** A thermostat has two
processors that must agree on how they talk to each other, so a version means both images or neither.
After the thermostat's own image, it waits for the thermostat's bootloader to confirm it took it and
for the restarted thermostat to report its new version, and stops without touching the radio if
either does not happen. At the end it reads which image the radio runs, and says DONE only when that
is the new one.

A few minutes is normal. **The connection dropping at the very end is success**: the radio restarts
to apply its image, which ends the link it was flashed over.

**Turn the thermostat's PIN off first**, in its Bluetooth menu. If it asks for a PIN, the script
cannot get in and stops after ten seconds saying so.

Afterwards the thermostat asks for the date and does nothing until it has one. Set it from the page,
from eQ-3's own app, or from Home Assistant.

## `ble_chip_via_uart.py` — when Bluetooth stops answering

**Try this first.** Take the batteries out and put them back, then hold **BOOST** on the main screen
until it reacts. Bluetooth can be switched off on the thermostat itself, and that button turns it back
on. It costs a minute and no tools.

If the radio is still silent, this script talks to it over a wire. Open the case and connect a
USB-to-serial adapter to the board's **PRG2** header:

| PRG2 pin | what it is | connect to |
|---|---|---|
| 1 | 3.3V | **nothing** |
| 2 | GND | adapter GND |
| 3 | radio RX | adapter **TX** |
| 4 | radio TX | adapter **RX** |
| 5 | VCC | **nothing** |

With the `PRG2` text the right way up, pin 1 is on the left. 115200 baud, 8N1. **Leave pins 1 and 5
unconnected**: the batteries power the board. An ST-Link on the SWIM header may stay connected.

```sh
python3 ble_chip_via_uart.py recover -p /dev/ttyUSB0
```

You don't need to do anything at the thermostat while it connects: the script keeps calling the
radio's boot ROM until it answers.

`recover` first saves the radio's whole memory to `eeprom_backup_<date>-<time>.bin`. Then it writes
the slot the radio is *not* running and checks every byte before switching to it, so a write that
fails halfway leaves the old image booting.

Then:

1. **Unplug the adapter.** While it is attached, the radio stays in its boot ROM and never starts the
   new image, so it looks as dark as before.
2. Power-cycle the thermostat and close the case.
3. Run `flash.py <device>` to finish over Bluetooth.

The rescue image is built to be found: it advertises twice a second, even if Bluetooth was switched
off on the thermostat. Replace it with `flash.py` as soon as the radio answers.

### When the script says the boot ROM never answered

A radio image that crashes at start-up never turns on its serial port, so the script calls into
silence. At power-on, the radio's boot ROM reads a header from the radio's memory chip, and **if that
read fails, it starts no firmware and waits on the serial port**. You make the read fail by holding
one pad at ground while the radio resets. This has recovered a radio whose image crashed before its
serial port started.

- **The pad is pin 22 of the radio module (BTM1), its SDA line.** Hold the board so the silkscreen dot
  beside the module is top-left: that corner is pin 1. Pins 1–12 run down the left side, 13–22 left to
  right along the bottom. Pin 22 is the **last pad on the right of the bottom row**, next to the corner
  pad. It has no trace or via, so touch it at the module's edge with a sewing needle.
- **Wire the needle to ground (PRG2 pin 2).** That is safe even if the needle slips: the pads beside
  it are pin 21 (the same bus, which only ever pulls low) and pin 23 (ground).
- **Reset the radio** by touching test pad **J2** to ground for a moment (back of the board, one of the
  four gold pads beside the `TA2` label), or by pulling the batteries.

Then:

1. Start the script first; it waits up to five minutes for the ROM:
   `python3 ble_chip_via_uart.py recover -p <port>`.
2. Press the needle on pin 22, reset the radio, and keep the needle there for two seconds.
3. When the script says the ROM answered, **lift the needle**. The script waits until the memory chip
   reads again, saves a backup of all of it, and only then writes.

**Do it all in ONE run of the script.** Every run starts by sending the ROM a reset, and in this state
that reset can reboot the radio into the crashed image, so a second run needs the needle again. That
is why `recover` saves its own backup instead of asking you to run `dump` first.

**Don't use isopropanol near the module.** It carries flux under the module, and while it dries SDA
leaks to ground, so reads return zeros for minutes at a time. If that happens, the script keeps
retrying and continues once the board is dry.

`python3 ble_chip_via_uart.py --help` lists the other commands. **`flash` overwrites the whole chip,
Bluetooth address included**, so use it only to restore a dump from the same thermostat; `flash-fw`
writes only the firmware and leaves the thermostat's identity alone.

## `rescue_radio_over_ble.py` — when Bluetooth answers but asks for a PIN you can't provide

For a thermostat with an **eQ-3 stock radio** that asks for a PIN you don't have. No wire and no
opening the case: stock radios ask to pair but do not enforce it, so this flashes the rescue radio
over the air without pairing. Linux only, as root:

```sh
sudo python3 rescue_radio_over_ble.py <device>
```

It installs the same rescue radio as the wire recovery, which never asks for a PIN, so `flash.py` or
the web page can then finish the job. A radio running this firmware (2.00 or later) does enforce pairing;
there the tool stops with a clear message, and the other routes apply.

It needs root because it opens a raw HCI socket and briefly takes the Bluetooth adapter down.

## If something goes wrong

**A failed transfer is not a dead device.** The radio checks its image before it switches over, so a
radio update that stops leaves the old firmware in place. Run it again.

The thermostat's own bootloader sits in memory that an update never touches. If its update stops
halfway, the display shows `UPD` and it waits for another one. **Do not remove the batteries**: that can
change the pairing PIN, and the display cannot show it while it says `UPD`. Keep the computer paired if
you paired it, and run `flash.py` again.

Each script starts with a long comment with the details, the traps and the measured numbers. That is
the reference; this page is the tour.
