/**
 * When this page runs inside the Android app, give it what Chrome would: Web Bluetooth, downloads and
 * file uploads (`androidBluetooth.ts`, `androidFiles.ts`). In a browser it does nothing.
 *
 * IMPORTED FIRST IN `main.tsx`, for its side effect: `link.ts` and `advert.ts` read
 * `navigator.bluetooth` and `BluetoothDevice` when they load, so the stand-ins must exist before then.
 */
import { installAndroidBluetooth } from './androidBluetooth'
import { installAndroidFiles } from './androidFiles'

installAndroidBluetooth()
installAndroidFiles()
