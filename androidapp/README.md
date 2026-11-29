# Android app

This is the native Android project scaffold for the eQ-3 thermostat app. It currently contains a
launchable placeholder screen; Bluetooth support and the React interface will be added in later
stages.

## Open and run

Open this `androidapp` directory in Android Studio, let Gradle sync, then run the `app` configuration
on an emulator or Android device. The project requires JDK 17 and Android SDK Platform 35. The app
currently targets Android 15 (API 35) and supports Android 6.0 (API 23) and later.

No Bluetooth permissions are declared yet. Add only the permissions needed when implementing the
native Bluetooth layer.
