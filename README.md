# eQ-3 custom firmware

[!["Buy Me A Coffee"](https://www.buymeacoffee.com/assets/img/custom_images/orange_img.png)](https://www.buymeacoffee.com/dbuezas)

All the added features, fixes and optimisations this firmware has are in the **[changelog](CHANGELOG.md)**.

**Home Assistant:** use [my eQ-3 integration](https://github.com/dbuezas/eq3btsmart) — highly recommended. Live state with less battery use, plus the thermostat's screen, buttons and settings.

[![Open your Home Assistant instance and open a repository inside the Home Assistant Community Store.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=dbuezas&category=integration&repository=eq3btsmart)

## ▶ [Open the app: dbuezas.github.io/eq3-custom-fw](https://dbuezas.github.io/eq3-custom-fw/)

It runs in your browser, talks to the thermostat over Bluetooth, and needs nothing installed.

Chrome or Edge only, on Android, Windows, macOS, Linux or ChromeOS. Safari and Firefox have no Web
Bluetooth, so **iPhones and iPads cannot do this at all**. You can install the page to your home
screen and it works with no network, which matters in a cellar with no wifi.

---

Alternative firmware for the **eQ-3 CC-RT-BLE** Bluetooth radiator thermostat, plus the tools to put
it on one. It keeps everything the original does and adds pair-less encrypted connections, BTHome
broadcasts for Home Assistant, a settable pairing PIN, a screen mirror, the thermostat's own buttons
as a remote control, and longer battery life.

Every eQ-3 firmware version is here too, so you can always put it back exactly as it was.

**[Bluetooth protocol →](PROTOCOL.md)** — everything a program needs to talk to a thermostat, if you
want to build your own integration or app.

**[Home Assistant forum post →](https://community.home-assistant.io/t/custom-firmware-for-the-eq-3-cc-rt-ble-bthome-broadcasts-50-more-battery/1025955)**

## If the page can't help

The **[`recovery-tools/`](recovery-tools/README.md)** folder installs the same firmware from a
computer, and gets Bluetooth back when it stops answering or asks for a PIN you don't have. Its
README says when to use each script, with every step.

## Afterwards

A freshly flashed thermostat asks for the date and does nothing until it has one — no measuring, no
heating, no broadcasts. Set it from the page, from eQ-3's own app, or from Home Assistant. That is
normal, not a failure.

**Watch out: eQ-3's Calor BT app cannot add a thermostat that runs this firmware.** If you want it in
Calor BT, add it there before you install; a thermostat added that way keeps working. Details in
[#15](https://github.com/dbuezas/eq3-custom-fw/issues/15).

## Warning

This is unofficial firmware, written by reading eQ-3's. It is not from eQ-3, not supported by them,
and it may void your warranty. You are installing it at your own risk.
