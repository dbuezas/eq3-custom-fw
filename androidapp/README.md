# Android app

The web app (`webapp/`) in a WebView, with Android's own Bluetooth behind it. The UI is bundled as
local assets, so it works offline.

The launcher icon reuses the web app's thermostat dial artwork with a warm red-orange dial to
distinguish the Android app.

## Build

Needs JDK 17, Android SDK Platform 34 and [bun](https://bun.sh) on `PATH`. Install the web app's
dependencies once:

```sh
cd webapp
bun install --frozen-lockfile
```

Then open `androidapp/` in Android Studio and run the `app` configuration, or:

```sh
cd androidapp
./gradlew assembleDebug    # .\gradlew.bat on Windows
```

Gradle's `preBuild` runs `bun run build:android`, which builds the web app straight into
`app/src/main/assets/` (so the Pages build in `webapp/dist` is never touched). The app targets
Android 14 (API 34) and installs from Android 6.0 (API 23), but the web app needs a current Android
System WebView, which an old phone may not get. CI builds the APK (`.github/workflows/android.yml`).

## How it fits together

**The web app runs unchanged.** `webapp/src/device/androidBluetooth.ts` turns Android's Bluetooth
into the slice of Web Bluetooth the web app calls, so the same code runs in Chrome and here,
firmware updates included; `androidFiles.ts` does the same for the export download and the import
file picker. A feature that needs Android adds to those stand-ins; it never asks which platform it
is on.

**One channel between the two halves**: `NativeBridge.kt` and `webapp/src/device/nativeBridge.ts`.
Behind it, `Bluetooth.kt` (scanning, connections, GATT) and `Files.kt` (the document picker) run on
the main thread only.

**A thermostat's id is its Bluetooth address**, so a saved or imported thermostat connects without
being picked again.

**Scanning** runs while the app is in the foreground and something needs it: a watched thermostat
or the open chooser. It pauses while a connection is being set up. Android 12 and later ask for the
Nearby devices permission; Android 6 to 11 ask for Location instead, and need Location turned on.

**Import and export** use the system document picker; no storage permission is needed. Backups
contain thermostat keys and PINs, so keep exported files safe.

The WebView loads only the bundled app (`WebViewAssetLoader`); any other link opens in the system
browser, so the bridge is never exposed to a remote page.
