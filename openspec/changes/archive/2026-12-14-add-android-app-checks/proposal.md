## Why

finalrun-agent #103 and #112 asked to check an app file before installing it. The iOS adapters do that since
`add-ios-real-devices`. Android installs had no check: a wrong build (an `.aab`, a split APK, an app that needs a
newer Android or another CPU) only failed inside `adb install`, with a terse `INSTALL_FAILED_*` code, or not at all
until the test ran against the wrong app.

## What Changes

- Read an APK's `AndroidManifest.xml` (Android binary XML) and native libraries without new dependencies: package
  name, version code and name, min and target SDK, `testOnly`, `debuggable`, split name, native ABIs.
- Refuse an install before any device command when the file is not an installable APK (`.aab`, `.apks`, split APK),
  needs a newer API level than the device, has native code for none of the device's ABIs, or has another or an invalid
  package name.
- `installApp` on the Android adapter: validate, then `adb install -r` (with `-t` for `testOnly` builds), so
  `appolo run` installs `app_file.android` like it does on iOS. It does not pass `-g`: runtime permissions are not
  granted up front, so tests see the app's permission prompts (a reinstall keeps grants the app already has).
  A locked lease installs only its own app.

## Out of scope

- Installing `.aab` or split APK sets (bundletool) and resolving resource references in the manifest.
- Signature checks: `adb install` verifies the APK signature itself.
