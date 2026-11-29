# Android app

This is the Android host for the eQ-3 thermostat React app. The UI is built from `webapp/` and
packaged as local WebView assets, so it remains available offline.

The launcher icon reuses the web app's thermostat dial artwork with a warm red-orange dial to
distinguish the Android app.

## Open and run

The Android build compiles the React app from `webapp/` and stages the output as local WebView
assets automatically. You do not need to run a separate React build. Node.js/npm must be installed
and available on `PATH`.

Before the first Android build, install the web app dependencies once:

```powershell
cd webapp
npm install --no-package-lock
```

Then open this `androidapp` directory in Android Studio, let Gradle sync, and run the `app`
configuration on an emulator or Android device. To build from PowerShell instead:

```powershell
cd androidapp
.\gradlew.bat assembleDebug
```

Gradle's `preBuild` task runs `npm run build:android`, which builds the React source and copies the
result into the Android app's assets. Install the web dependencies again only if they are missing
or the web app's dependencies have changed. The project requires JDK 17 and Android SDK Platform
34. It targets Android 14 (API 34) and supports Android 6.0 (API 23) and later.

## BLE permissions and scanning

The app requests the permissions when it first starts scanning. Android 12 and later use the
Nearby devices permissions for BLE scanning and connections. Android 6 through 11 require runtime
Location permission for BLE scans, and Android also requires Location services to be enabled on
those versions; the app does not use scan results to determine location.

While the activity is visible, Android continuously scans for eQ-3 advertisements. The native
transport forwards BTHome service data to the React app, which decodes and displays readings
without opening a GATT connection. Scanning pauses while the app is in the background and resumes
when it returns to the foreground. The **Add** action shows nearby matching devices; choosing one
opens a GATT connection. Saved rows can reconnect using an opaque, stable handle; the Bluetooth
address itself is not sent to JavaScript.

## Import and export

The Android **Import** and **Export** buttons use the system document picker. Choose a JSON backup
to merge on import, or choose where to save `thermostats.json` on export. No broad storage
permission is required. Backups contain thermostat keys and PINs, so store exported files securely.

## Bluetooth boundary

The React UI calls Android through a typed request/event bridge hosted by the app's local WebView.
`BluetoothJavascriptBridge` delegates to `AndroidBluetoothTransport`; the React code continues to
own the thermostat protocol, parsing, encryption, and command queue. The native transport handles
BLE scanning, GATT connection and service discovery, reads, writes, and notifications.

Firmware updates are intentionally disabled in the Android app until the update process has been
verified on Android hardware. They remain available in the web app.

The WebView loads only bundled app content through `WebViewAssetLoader`; external navigation is
blocked because the JavaScript bridge must not be exposed to remote pages. `StubBluetoothTransport`
remains available for development, but the activity uses the Android transport.
