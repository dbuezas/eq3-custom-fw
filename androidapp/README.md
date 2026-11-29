# Android app

This is the native Android project scaffold for the eQ-3 thermostat app. It currently contains a
launchable placeholder screen; Bluetooth support and the React interface will be added in later
stages.

## Open and run

Open this `androidapp` directory in Android Studio, let Gradle sync, then run the `app` configuration
on an emulator or Android device. The project requires JDK 17 and Android SDK Platform 34. The app
currently targets Android 14 (API 34) and supports Android 6.0 (API 23) and later.

No Bluetooth permissions are declared yet. Add only the permissions needed when implementing the
native Bluetooth layer.

## Bluetooth boundary

The React UI will call Android through a small, typed request/event bridge hosted by the app's local
WebView. The bridge will delegate to `BluetoothTransport`; the React code will continue to own the
thermostat protocol, parsing, encryption, and command queue. The native transport is responsible for
Bluetooth scanning, GATT connection lifecycle, reads, writes, and notifications. Device IDs exposed
to the UI are opaque handles, not Bluetooth addresses.

Only bundled app content should be allowed to use the WebView bridge; do not load remote pages into
that WebView. `StubBluetoothTransport` currently returns an explicit not-implemented error for every
operation. The placeholder app's **Test Bluetooth stub** button demonstrates that response.
