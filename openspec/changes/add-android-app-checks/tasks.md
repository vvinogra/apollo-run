<!-- Bead: appolo-a2g.4 (`bd show appolo-a2g.4`). -->

## 1. APK metadata

- [x] 1.1 Android binary XML reader (`core/axml.ts`) with bounds checks on every offset
- [x] 1.2 `readAndroidAppMetadata`, `androidAppProblems`, `validateAndroidApp`
- [x] 1.3 Tests: generated manifests (UTF-8 and UTF-16 pools, obfuscated names), `.aab`/`.apks`/split APKs, truncated and corrupted files, every problem listed

## 2. Install on Android

- [ ] 2.1 `AndroidDriver.installApp`: device API level and ABIs from getprop, validate, `adb install -r` (`-t` for testOnly)
- [ ] 2.2 Tests with the fake host; the emulator smoke test reads the real sample APK's metadata
