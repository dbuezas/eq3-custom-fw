# Android app

This is the Android host for the eQ-3 thermostat React app. The UI is built from `webapp/` and
packaged as local WebView assets, so it remains available offline.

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

No Bluetooth permissions are declared yet; add them when implementing the native Bluetooth layer.

## Bluetooth boundary

The React UI calls Android through a typed request/event bridge hosted by the app's local WebView.
`BluetoothJavascriptBridge` delegates to `BluetoothTransport`; the React code continues to own the
thermostat protocol, parsing, encryption, and command queue. The native transport boundary covers
Bluetooth scans, GATT connection lifecycle, reads, writes, and notifications. Device IDs exposed to
the UI are opaque handles, not Bluetooth addresses.

The WebView loads only bundled app content through `WebViewAssetLoader`; external navigation is
blocked because the JavaScript bridge must not be exposed to remote pages. `StubBluetoothTransport`
currently returns an explicit not-implemented error for every Bluetooth operation.
