#!/usr/bin/env python3
"""
Flash the rescue radio image over the air, with no pairing -- a last resort when the thermostat's
Bluetooth asks for a PIN you cannot provide and nothing else can get in.

WHAT IT IS FOR. Some eQ-3 stock radio images announce a pairing PIN but do not actually enforce it:
the radio sends an SMP Security Request after you connect, and then serves GATT whether or not you
pair. This tool exploits exactly that: it connects without pairing and flashes the rescue image (our
2.00 radio, which never asks for a PIN). After it runs, the thermostat is reachable with no pairing,
so you finish normally in the web app (https://dbuezas.github.io/eq3-custom-fw/) or with flash.py.

WHEN IT DOES NOTHING. Our own radios (2.00 and later) enforce pairing for real, so on one of those the
first OTA write is refused and this tool stops with a clear message. It buys nothing there, and it is
not needed there either -- a device running our radio is reachable the normal ways
(eep_ble_pin_off over the ST-Link, RECOVER_BLE/RESET_BLE from the STM8, or the web app once paired).
You never have to know which case you are in: run it, and it either flashes or tells you it does not
apply.

The rescue image is read from the firmware catalogue (rescue_radio), the same one flash.py and
ble_chip_via_uart.py use, so there is no version or variant to choose.

REQUIREMENTS. Linux, root (it takes a raw HCI socket and briefly takes the adapter down), and bumble:
    pip install -r requirements.txt     # or: pip install bumble

USAGE.
    rescue_radio_over_ble.py <address> [--adapter hci0]

    address:   BLE MAC (e.g. 00:1A:22:AA:BB:CC)
    --adapter: Bluetooth adapter (default: hci0)

Bumble talks straight to the HCI adapter, so it bypasses the Linux kernel's SMP path and connects
without pairing; the device's Security Request is ignored.
"""
import asyncio
import fcntl
import os
import socket
import struct
import sys
from pathlib import Path

from bumble.core import ProtocolError
from bumble.device import Device
from bumble.hci import Address, OwnAddressType
from bumble.host import Host
from bumble.transport import open_transport

# BLE OTA UUIDs (WICED Smart ws_upgrade)
OTA_CONTROL_UUID = "E3DD50BF-F7A7-4E99-838E-570A086C666B"
OTA_DATA_UUID = "92E86C7A-D961-4091-B74F-2409E72EFE36"

HCIDEVDOWN = 0x400448CA
HCIDEVUP = 0x400448C9


# --- CRC32 (Broadcom WICED variant) ---


def _bitrev(value, width):
    result = 0
    for i in range(width):
        if value & (1 << i):
            result |= 1 << (width - 1 - i)
    return result


def crc32_wiced(data):
    crc = 0xFFFFFFFF
    for byte in data:
        crc ^= _bitrev(byte, 8) << 24
        for _ in range(8):
            if crc & 0x80000000:
                crc = ((crc << 1) ^ 0x04C11DB7) & 0xFFFFFFFF
            else:
                crc = (crc << 1) & 0xFFFFFFFF
    return _bitrev(crc, 32) ^ 0xFFFFFFFF


def rescue_image():
    """The rescue image's bytes, read and checked through flash.py -- the one place that knows the
    catalogue, so a truncated or wrong file is caught before a byte reaches the thermostat."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    try:
        import json
        from flash import FIRMWARE, image  # noqa: PLC0415
    except ImportError as e:
        sys.exit(f"cannot read the firmware catalogue ({e}).\n"
                 f"  pip install -r requirements.txt")
    entry = json.load(open(os.path.join(FIRMWARE, "catalogue.json"))).get("rescue_radio")
    if not entry:
        sys.exit("no rescue image is staged in this folder.")
    return open(image(entry), "rb").read()    # image() checks the file and returns its PATH


# --- HCI adapter control ---


def hci_down(hci_idx):
    ctl = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_RAW, socket.BTPROTO_HCI)
    try:
        fcntl.ioctl(ctl.fileno(), HCIDEVDOWN, hci_idx)
    except Exception as e:
        print(f"  Warning bringing hci{hci_idx} down: {e}")
    ctl.close()


def hci_up(hci_idx):
    ctl = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_RAW, socket.BTPROTO_HCI)
    try:
        fcntl.ioctl(ctl.fileno(), HCIDEVUP, hci_idx)
    except Exception as e:
        print(f"  Warning bringing hci{hci_idx} up: {e}")
    ctl.close()


async def main():
    import argparse
    parser = argparse.ArgumentParser(
        description="Flash the rescue radio over BLE without pairing (last-resort recovery)")
    parser.add_argument("address", help="BLE MAC address (e.g. 00:1A:22:AA:BB:CC)")
    parser.add_argument("--adapter", default="hci0",
                        help="Bluetooth adapter (default: hci0)")
    args = parser.parse_args()

    address = args.address
    try:
        hci_idx = int(args.adapter.replace("hci", ""))
    except ValueError:
        print(f"ERROR: Invalid adapter '{args.adapter}', expected e.g. hci0")
        return

    fw_data = rescue_image()
    crc = crc32_wiced(fw_data)
    print(f"Rescue image: {len(fw_data)} bytes, CRC32: 0x{crc:08X}")

    print(f"Bringing hci{hci_idx} down...")
    hci_down(hci_idx)

    try:
        async with await open_transport(f"hci-socket:{hci_idx}") as (
            hci_source,
            hci_sink,
        ):
            device = Device(name="eq3flasher", host=Host(hci_source, hci_sink))
            device.classic_smp_enabled = False
            device.le_smp_enabled = False
            await device.power_on()

            print(f"Connecting to {address}...")
            connection = await asyncio.wait_for(
                device.connect(
                    Address(address, address_type=Address.PUBLIC_DEVICE_ADDRESS),
                    own_address_type=OwnAddressType.PUBLIC,
                ),
                timeout=15.0,
            )
            print(f"Connected! handle=0x{connection.handle:04X}")

            connection.on(
                "disconnection",
                lambda reason: print(f"  !! DISCONNECTED: reason={reason}"),
            )
            connection.on(
                "security_request",
                lambda *a: print("  (Security request ignored — connecting without pairing)"),
            )

            client = connection.gatt_client

            print("Discovering services...")
            await client.discover_services()

            ota_control = None
            ota_data = None
            for svc in client.services:
                try:
                    await svc.discover_characteristics()
                except Exception as e:
                    print(f"  !!! Characteristic discovery failed for {svc.uuid}: {e}")
                    continue
                for char in svc.characteristics:
                    uuid_str = str(char.uuid).upper()
                    if uuid_str == OTA_CONTROL_UUID:
                        ota_control = char
                    elif uuid_str == OTA_DATA_UUID:
                        ota_data = char

            if not ota_control or not ota_data:
                print("ERROR: OTA service not found!")
                return

            print(f"\nOTA Control: handle=0x{ota_control.handle:04X}")
            print(f"OTA Data:    handle=0x{ota_data.handle:04X}")

            notification_queue = asyncio.Queue()

            def on_notify(value):
                notification_queue.put_nowait(bytes(value))

            await ota_control.discover_descriptors()
            await ota_control.subscribe(on_notify)

            async def wait_notify(timeout=10.0):
                try:
                    return await asyncio.wait_for(notification_queue.get(), timeout)
                except asyncio.TimeoutError:
                    return None

            print("\n--- Flashing rescue radio ---")

            print("  Preparing download...")
            # The guard: this first OTA write is the one the radio refuses if it truly enforces
            # pairing. An ATT error here means this is one of those radios (ours, 2.00+), where the
            # tool does not apply -- not a failure to report.
            try:
                await ota_control.write_value(
                    struct.pack("<BH", 1, len(fw_data)), with_response=True
                )
            except ProtocolError as e:
                print(f"\n  This radio enforces pairing (ATT error: {e}).")
                print("  That is our firmware (2.00 or later), so this tool does not apply and is not")
                print("  needed -- use the web app once paired, or recover from the STM8/ST-Link.")
                return
            resp = await wait_notify()
            if resp is None or resp[0] != 0:
                print(f"  Failed prepare: {resp}")
                return

            print("  Starting download...")
            await ota_control.write_value(struct.pack("<B", 2), with_response=True)
            resp = await wait_notify()
            if resp is None or resp[0] != 0:
                print(f"  Failed start: {resp}")
                return

            print("  Transferring...")
            offset = 0
            last_pct = -1
            while offset < len(fw_data):
                end = min(offset + 20, len(fw_data))
                await ota_data.write_value(fw_data[offset:end], with_response=True)
                offset = end
                pct = (offset * 100) // len(fw_data)
                if pct >= last_pct + 10:
                    print(f"    {pct}%")
                    last_pct = pct

            print(f"  Verifying (CRC32=0x{crc:08X})...")
            await ota_control.write_value(struct.pack("<BI", 3, crc), with_response=True)
            resp = await wait_notify(timeout=30.0)
            if resp and resp[0] == 0:
                print("\n  Rescue radio flashed. The device reboots now, reachable with no pairing.")
                print("  Finish in the web app or with flash.py.")
            elif resp:
                print(f"\n  Verify failed: {resp.hex()}")
            else:
                print("\n  No verify response (device likely rebooted — flash probably succeeded)")
    finally:
        print(f"\nBringing hci{hci_idx} back up...")
        hci_up(hci_idx)
        # The adapter can come back up while BlueZ still reports it as unpowered (#27).
        print("If Bluetooth stays off, run: bluetoothctl power on")


asyncio.run(main())
