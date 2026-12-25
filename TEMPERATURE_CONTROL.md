# How the thermostat controls the temperature

This is eQ-3's original algorithm. My firmware doesn't change it. I worked it out from the 1.48 firmware, and checked my model of it against the real code, value by value.

It is a **PI controller**: the valve opening is the sum of two parts.

- **`P` (proportional)** looks at now: the further the room is below the target, the more it opens.
- **`I` (integral)** looks at the past: it grows a little all the time the room is too cold and shrinks while it is too warm. It finds the opening that this room needs to stay at the target.

There is no `D` (derivative) part, so it doesn't look at how fast the room warms up. Only the open-window detection does something similar.

## The algorithm

```python
# Temperatures are in 0.1 °C. The valve goes from 0 (shut) to 255 (fully open).
# int() drops the decimals.

last_x = []     # the last 5 readings, newest first
I = 0
P_hold = 0
valve = 0
last_error = 0


# Runs every 2 minutes, except during a boost. The reading includes your offset.
def control(reading, target):
    global last_x, I, P_hold, valve, last_error

    # From 17 °C up, 1 °C counts as 0.73 °C
    x = reading if reading < 170 else int(reading * 8 / 11) + 47
    last_x = [x] + (last_x or [x] * 4)[:4]

    # A sudden drop means that a window was opened
    if window_detection_on and x + 16 < max(last_x):
        open_window()                   # for the window time
    if window_is_open():
        target = window_temperature

    # The simple cases. They don't change I or P
    if reading < 50: return 255         # frost protection
    if target == OFF: return 0
    if target == ON: return 255
    if reading >= 296: return 0

    error = target - int(sum(last_x) / 5)

    # I: adds up the error over time, but doesn't shrink while the valve is shut
    if not (valve == 0 and error < 0):
        I += int(error * 150 / 16)
    I = min(max(I, -8200), 45000)

    # P: follows the error
    gain = 180 if -15 <= error <= 15 else 300
    P = int(error * gain / 16)
    if error >= 11:
        P = max(P, P_hold)              # may only rise while the room is this cold
    P_hold = P
    P = min(P, 153)                     # 60 % of the valve

    wanted = int(I / 256) + P

    # Small changes don't move the motor, to save battery
    if   error >= 11:  dead_band = 20   # 8 % of the valve
    elif error >= 3:   dead_band = 12
    elif error >= -1:  dead_band = 3 if error == last_error else 0
    elif error >= -19: dead_band = 12
    else:              dead_band = 10
    if wanted < -1:    dead_band = 0    # shutting is always allowed
    last_error = error

    wanted = min(max(wanted, 0), 255)
    if abs(wanted - valve) > dead_band:
        valve = wanted
    return valve
```

## What this means in practice

**It aims above your target.** From 17 °C up, `x` squeezes the scale: 1 °C on the sensor counts as 0.73 °C. So `error` is zero at a higher reading:

| target | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24 |
|---|---|---|---|---|---|---|---|---|
| reading it aims at | 17.0 | 18.3 | 19.7 | 21.1 | 22.5 | 23.8 | 25.2 | 26.6 |

It is probably on purpose: the sensor sits next to the radiator, where it is warmer than in the rest of the room. The thermostat always shows and sends the real reading. If the room ends up too warm or too cold, change the offset.

**`P` is fast, `I` is slow.** From 17 °C up, `P` changes the valve by 32 % per °C, within 10 minutes. It gives at most 60 %. `I` changes it by 3 % per hour per °C, and gives between -13 % and 69 %. Opening the valve fully always needs both.

## Why it overshoots

`I` only shrinks while the room is *above* the temperature it aims at. If it grew too much while the room was cold, the room has to be too warm for some time to undo it.

This is the valve opening with a target of 21 °C, for the two extremes of `I`:

| reading | 20 | 21 | 22 | 22.5 | 23 | 24 | 24.7 |
|---|---|---|---|---|---|---|---|
| `I` is 0 | 60 % | 48 % | 13 % | 0 % | 0 % | 0 % | 0 % |
| `I` is full (45000) | 100 % | 100 % | 82 % | 69 % | 51 % | 20 % | 0 % |

- **It fills in hours.** With the same target, `I` goes from 0 to full in 4 h if the room stays at 17 °C, and in 9 h at 20 °C.
- **It empties slowly.** From full, the valve takes 22 h to shut if the reading stays at 23.2 °C, and 4 h at 24 °C.

So it overshoots most after a long time below the target: a room that warms up slowly from cold, or a boiler or pump that was off. In the second case `I` fills up although opening the valve can't help.

Controllers usually stop `I` from growing once the valve is fully open. eQ-3 seems to have tried: the code checks whether `valve` is 256, but it only goes up to 255, so the check never works (I left it out above). Checking for 255 would help little, because the valve often waits at about 95 %, inside `dead_band`.

**What empties `I`:** time above the target, or a restart, for example by taking the batteries out. Changing the target, a boost, OFF and On don't change it. It also keeps its value while the valve is shut.
