# Hardware

What is on the board of an eQ-3 CC-RT-BLE, what each pin does and how its two chips talk to each other,
for anyone who wants to write firmware for it. How eQ-3's firmware works inside, its encryption and its
bootloader are not covered here.

I worked this out from my own thermostats, without a schematic. Where I could not confirm something on
a device, the text says so. Check it on your board before you drive a pin.

## Before you erase anything

**In practice, erasing the thermostat chip is a one-way door.** It ships read-out protected: a programmer can't
read its flash. Removing the protection erases the whole chip, including:

- eQ-3's firmware and mine
- the bootloader, so **updates over Bluetooth stop working**, from the web page, from eQ-3's app and
  from `flash.py`
- the serial number, the settings and the schedule

After that you can't put eQ-3's firmware or my mod back. Both are encrypted, and the bootloader you just
erased is what decrypts them.

To have a way back, you need a copy of the bootloader **before** you erase the chip. That means finding
the encryption keys, using them to make an encrypted firmware that reads the bootloader out, and
installing it over Bluetooth like any other update. I won't share the keys or the bootloader, because I
don't want to get into legal trouble.

## The two processors

| | thermostat chip | radio |
|---|---|---|
| part | ST **STM8L052C6** | Broadcom **BCM20736** (Cortex-M3) |
| on the board | `IC1`, front | `BTM1`, back |
| does | buttons, display, motor, sensors, heating logic | Bluetooth |
| memory | 32 KB flash, 2 KB RAM, 256 B EEPROM | loads its firmware into RAM from its internal EEPROM |
| programmed through | SWIM on the `PRG1` header, with an ST-Link | UART on the `PRG2` header, or over Bluetooth |

They are joined by a UART and two wake lines. You can replace the firmware of one and keep the other.

An ST-Link's 3.3 V line also powers the board, so while one is plugged in, taking the batteries out does not restart anything.

## Pins of the thermostat chip

| pin | what it is | setup |
|---|---|---|
| PA0 | COMFORT button (the sun and moon one) | input, pull-up, low when pressed |
| PA2 / PA3 | UART to the radio, TX / RX | USART1, remapped to port A |
| PB4 | supply of a second temperature divider, factory test only | output |
| PB5 | factory test input, high on a normal unit | input, pull-up |
| PC0 / PC1 | wheel, phase A / B | input, **no** pull-up |
| PC2 | MODE button | input, pull-up, low when pressed |
| PC3 | room temperature sensor | analog, ADC channel 5 |
| PC4 | BOOST button | input, pull-up, low when pressed |
| PC5 / PC6 | 32.768 kHz crystal | LSE |
| PC7 | supply of the room sensor's divider | output |
| PD4–PD7 | valve motor | output, see [Motor](#motor) |
| PE6 | wake line from the radio | input, no pull-up |
| PE7 | wake line to the radio | output |
| PF0 | motor sense | analog, ADC channel 24 |
| 22 pins | display: COM0–COM3 and SEG0–SEG17 | LCD controller, see [Display](#display) |

There are no spare pins. The second temperature input is ADC channel 13. I don't know whether a sensor
is fitted there on normal units.

The wheel gives two edges per click. All buttons, the wheel and PE6 can wake the chip from halt
through their external interrupts.

## Motor

A small brushed DC gear motor pushes the valve pin. PD4–PD7 each switch one side of an
H-bridge. Assume **the firmware is the only thing that prevents a short circuit**.

| pin | switches | conducts when the pin is |
|---|---|---|
| PD7 | leg 1, high side | **low** |
| PD6 | leg 1, low side | high |
| PD4 | leg 2, high side | **low** |
| PD5 | leg 2, low side | high |

| PD7 PD6 PD5 PD4 | port D, high nibble | result |
|---|---|---|
| 1 0 0 1 | `0x90` | everything off. **Set this first at start-up** |
| 0 0 1 1 | `0x30` | drive, plunger out (valve closes) |
| 1 1 0 0 | `0xC0` | drive, plunger in (valve opens) |
| 1 1 1 1 | `0xF0` | brake, both ends to ground |
| 0 0 0 0 | `0x00` | brake, both ends to the battery |

- **Never have PD7 low with PD6 high, or PD4 low with PD5 high.** Each pair shorts the batteries.
- **Go through `0x90` between any two states**, and wait a few milliseconds there. Two separate bit
  writes pass through a state in between, and that state must be a safe one too.
- **Never leave these pins floating.** The bridge then turns on by itself, sometimes and not
  repeatably. The board then drew 6.4 mA with both chips doing nothing.

I derived which side each pin switches from how the levels behave, and which way each one moves the
plunger from my simulator. Neither was checked with a scope, so try it first through a current-limited
supply, with the thermostat off the valve.

There is no position sensor and no end switch. PF0 is the only feedback: it is a tap across both motor
terminals and reads about half scale while driving. The position has to be estimated from it, and the
end stops show as a stall.

| measured at 3.3 V | |
|---|---|
| current while driving | 17 mA mean, 125 mA peak |
| closing | about 1 minute |

## Room temperature sensor

An NTC in a divider that is only powered while you measure:

1. Set PC7 high.
2. Convert ADC channel 5 (12 bits).
3. Set PC7 low.

The divider and the ADC share the supply, so the battery voltage cancels out. A **higher** reading is
**colder**. This line fits normal room temperatures:

```
°C ≈ 78.0 − 0.0259 × reading
```

The sensor sits inside the case, next to the radiator, so it reads warmer than the room while the
radiator is hot. See [Temperature control](TEMPERATURE_CONTROL.md).

**Battery voltage** has no pin. Measure the chip's internal reference with the ADC and work the supply
out from it.

## Display

A bare glass panel on the chip's own LCD controller: 4 commons × 18 segment lines (SEG0–SEG17), 1/4 duty.
The numbers
are `COM·SEG`: `2·10` is COM2 with SEG10.

![The display, with the COM and SEG line of every segment](hardware-lcd.svg)

These are all the segments the glass has. I checked the icons, the schedule bar and the weekdays by
lighting them one at a time.

In the controller's memory, a segment is bit `COM × 28 + SEG`, counted from `LCD_RAM0`.

<details>
<summary>The same as tables</summary>

**Digits**, numbered from the left. Segments are named the usual way: `a` top, then clockwise, `g` middle.

| | a | b | c | d | e | f | g |
|---|---|---|---|---|---|---|---|
| digit 1 | COM0 SEG7 | COM1 SEG7 | COM2 SEG7 | COM3 SEG7 | COM2 SEG9 | COM0 SEG9 | COM1 SEG9 |
| digit 2 | COM0 SEG5 | COM1 SEG5 | COM2 SEG5 | COM3 SEG5 | COM2 SEG6 | COM0 SEG6 | COM1 SEG6 |
| digit 3 | COM0 SEG3 | COM1 SEG3 | COM2 SEG3 | COM3 SEG3 | COM2 SEG4 | COM0 SEG4 | COM1 SEG4 |
| digit 4 | COM0 SEG1 | COM1 SEG1 | COM2 SEG1 | COM3 SEG1 | COM2 SEG2 | COM0 SEG2 | COM1 SEG2 |

**Icons**

| icon | where | | icon | where |
|---|---|---|---|---|
| sun | COM0 SEG11 | | `Auto` | COM3 SEG11 |
| moon | COM2 SEG11 | | `Manu` | COM3 SEG10 |
| suitcase | COM2 SEG10 | | `°` | COM0 SEG0 |
| open window | COM1 SEG11 | | `%` | COM1 SEG0 |
| battery | COM2 SEG0 | | hour scale under the bar | COM3 SEG0 |
| colon | COM3 SEG6 | | | |

**Decimal points**: after digit 2 at COM3 SEG4, after digit 3 at COM3 SEG2.

**Weekdays**

| Mon | Tue | Wed | Thu | Fri | Sat | Sun |
|---|---|---|---|---|---|---|
| COM1 SEG10 | COM0 SEG10 | COM3 SEG9 | COM3 SEG8 | COM2 SEG8 | COM1 SEG8 | COM0 SEG8 |

**Schedule bar**, 24 slots from left to right. Each segment line drives four of them, and the order of
the commons alternates:

| slots | line | commons, left to right |
|---|---|---|
| 1–4 | SEG12 | 3 2 1 0 |
| 5–8 | SEG13 | 0 1 2 3 |
| 9–12 | SEG14 | 3 2 1 0 |
| 13–16 | SEG15 | 0 1 2 3 |
| 17–20 | SEG16 | 3 2 1 0 |
| 21–24 | SEG17 | 0 1 2 3 |

</details>

The internal drive voltage works. Contrast (`CC` in `LCD_CR2`) is readable from 0 to about 5; above that
the panel gets harder to read at an angle. The whole panel costs about 6 µA.

## Radio

| radio pin | thermostat chip pin | what it is |
|---|---|---|
| P2.1 | PA3 | UART, radio to thermostat chip |
| P2.0 | PA2 | UART, thermostat chip to radio |
| P0.1 | PE6 | wake line, active high |
| P0.3 | PE7 | wake line, active high |

The UART runs at 9600 baud, 8N1. What travels on it is in [the next
section](#the-link-between-the-two-chips). I found no line that lets one chip reset the other.

`PRG2` is a different UART, the radio's own programming port. Its pinout, how to reach a radio that no
longer starts, and the reset pad `J2` are in [the recovery tools](recovery-tools/README.md).

## The link between the two chips

You need this if you replace the firmware of one chip and keep the other. The radio passes commands from
Bluetooth to the thermostat chip and the answers back. What the commands and answers mean is in
[Bluetooth protocol](PROTOCOL.md); this section is only how they travel on the board.

### Sending

1. Raise your wake line (PE7 on the thermostat chip, P0.1 on the radio).
2. Wait for the other chip to wake up. The radio needs up to 6 ms, so 25 ms is safe. The radio gives the
   thermostat chip 5 ms.
3. Send the frame.
4. Lower the line **after the last byte has left the wire**, not when you hand it to the UART. Lowering it
   early loses the end of the frame.

**Always lower the line again.** Neither chip sleeps while the other one's line is high, and that costs
milliamps.

### A frame

```
FD <payload> <CRC high> <CRC low>
```

- `FD` starts a frame. It appears nowhere else.
- The **CRC** is CRC-16 with polynomial `0x8005`, start value `0xFFFF`, no reflection and no final XOR. It
  covers the payload, before escaping, and not the `FD`.
- **Escaping**: inside the payload and the CRC, `FC` and `FD` are sent as `FC` and then the byte with its
  top bit cleared, so `FD` becomes `FC 7D`. The receiver sets that bit again. It does this for any byte
  after `FC`.
- **There is no length field.** Both sides know the length from the first payload byte.

```python
def frame(payload):
    crc = 0xFFFF
    for b in payload:
        crc ^= b << 8
        for _ in range(8):
            crc = (crc << 1 ^ 0x8005 if crc & 0x8000 else crc << 1) & 0xFFFF
    out = [0xFD]
    for b in [*payload, crc >> 8, crc & 0xFF]:
        out += [0xFC, b & 0x7F] if b in (0xFC, 0xFD) else [b]
    return bytes(out)

frame([0x91])   # FD 91 7E 67
```

### Radio to thermostat chip

The payload is the command as the phone wrote it. The radio only passes on commands it knows, and it
sends each one at a fixed length, whatever the phone wrote. That is the length in [Bluetooth
protocol](PROTOCOL.md), except for `0x11` (5 bytes) and `0x30` (16 bytes). The extra bytes are leftovers,
so ignore them.

One command comes from the radio itself: `90 <PIN: 3 bytes, low byte first>` tells you the pairing PIN to
show. It is the answer to `91` below.

### Thermostat chip to radio

These go on to the phone as a notification, without the `FD` and the CRC. The length must be exact:

| payload | bytes | what it is |
|---|---|---|
| `01 …` | 15 | the version, or the answer to a 2.00 command |
| `02 01 …` | 15 | the status, filled up with zeros |
| `02 02 <day>` | 3 | a day of the schedule was stored |
| `02 80` | 2 | command refused |
| `21 …` | 16 | one day of the schedule |

These are for the radio:

| payload | what the radio does |
|---|---|
| `91` | answers with command `90` and the pairing PIN |
| `BB 01` | turns Bluetooth on, remembers it, and advertises fast (every 100 ms) so a phone finds it |
| `BB 00` | goes back to one advert per second |
| `DC <off> <serial: 10 bytes>` | stores the serial. **If `<off>` is 1 it also turns Bluetooth off**, and it stays off until `BB 01` |

During an update, these four go out as **two bare bytes, with no CRC**. The radio turns each into an answer
to the phone:

| on the wire | the phone gets | meaning |
|---|---|---|
| `FD CB` | `A0 11` | ready for an update |
| `FD 22` | `A1 22` | chunk accepted |
| `FD 33` | `A1 33` | chunk rejected, send it again |
| `FD A1` | `A1 44` | finished. Also sent at every start |

**Never send `FD CC` or `FD FF` to an eQ-3 radio.** They are factory tests. `CC` stops the advertising, and
`FF` also turns the radio's watchdog off. The radio acts on them, and on the four above, **before it checks
any CRC**. So one lost byte can turn a value inside your frame into one of them. To avoid that, escape `91`,
`A1`, `BB`, `CB`, `CC`, `DC` and `FF` too, except as the first payload byte. The radio undoes it like any
other escape.

An eQ-3 radio has a bug here: it loses a frame whose **last** byte is escaped. Expect that and send again.
My radio firmware fixes it and ignores `CC` and `FF`.

### Extra frames of my radio firmware

An eQ-3 radio ignores these. They have a length byte, which counts what follows it, without the CRC.

| payload | what it is |
|---|---|
| `0B 07 <temp: 2> <target> <battery: 2> <valve> <status>` | what the [broadcast](PROTOCOL.md#3-the-broadcast--bthome-v2) is made from |
| `0C 03 <button> <event> <steps>` | a button or the wheel, broadcast at once |
| `0D 01 <flags>` | bit 0: broadcast the sensor data. Bit 1: ask for the pairing PIN |
| `0E 03 <PIN: 3 bytes>` | sets the pairing PIN, two digits per byte. `000000` goes back to a random one |
| `0F 01 5A` | forgets the PIN and the encryption key |
| `10 01 A5` | forgets every paired phone |
| `11 01 <1..3>` | how often it advertises: faster, normal, slower |

- **`0B`**: temperature in 0.1 °C and battery in mV, both high byte first. Target in half degrees. Valve
  from 0 to 255. The status is the same byte as in the status answer. My firmware sends this when something
  changes, and about once a minute otherwise.
- **`0C`**: button 1 BOOST, 2 MODE, 3 COMFORT, 4 wheel. Event for a button: 1 press, 4 long press, `80` hold,
  with 0 steps. For the wheel: 1 left, 2 right.

## Programming the thermostat chip

Connect an ST-Link V2 to the board's `PRG1` header:

| PRG1 pin | what it is |
|---|---|
| 1 | SWIM |
| 2 | VCC |
| 3 | NRST. I did not probe this one |
| 4 | GND |

[`stm8flash`](https://github.com/vdudouyt/stm8flash)
works, with `-c stlinkv2 -p stm8l052c6`.

- **While the chip is protected, reads return `0x71` everywhere.** That is not its content.
- **`-u` removes the protection and erases the chip.** Read [Before you erase
  anything](#before-you-erase-anything) first. Writing the option bytes does not remove it.
- **Every `stm8flash` call stops the chip, reads too.** Run it with `-R` at the end to start it again.
- **Unplug the ST-Link from the board** when you are done, not only from the computer.

## Power

Measured at 3.3 V with my firmware on both chips. With eQ-3's radio firmware the first two are about
70 µA higher.

| state | current |
|---|---|
| asleep, display on, radio advertising | 32–36 µA |
| the same averaged over time, one Bluetooth broadcast per second | about 140 µA |
| thermostat chip never sleeping | 2.4 mA |
| motor driving | 17 mA |

Sleep in active-halt with the display running from the 32.768 kHz crystal, and wake on the RTC and the
buttons.
