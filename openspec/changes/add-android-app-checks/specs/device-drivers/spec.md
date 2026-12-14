## ADDED Requirements

### Requirement: Android app checks before install
Before installing the app under test on Android, the host SHALL read the APK's manifest and native libraries and
SHALL refuse the install, before any device command, naming every problem: not an installable APK (`.aab`, `.apks`,
split APK, a base APK that requires its splits), a minimum SDK above the device's API level, no native code for the device's ABIs, or a package name that
differs from the expected one or is not a valid app id (finalrun-agent #103, #112).

#### Scenario: App bundle instead of an APK
- **WHEN** the app file is an `.aab` bundle
- **THEN** the install is refused with a message saying a bundle cannot be installed directly and an APK is needed

#### Scenario: App needs a newer Android
- **WHEN** the APK's minSdkVersion is 35 and the device has API level 34
- **THEN** the install is refused with a message naming both levels, and no adb command runs

#### Scenario: Native code for another CPU
- **WHEN** the APK has native libraries only for `x86_64` and the device supports `arm64-v8a` and `armeabi-v7a`
- **THEN** the install is refused with a message naming both lists

#### Scenario: Obfuscated manifest
- **WHEN** the manifest's attribute names were stripped by a resource shrinker
- **THEN** the version and SDK values are still read by their framework attribute ids

#### Scenario: Base APK of a split set
- **WHEN** the APK's manifest sets `isSplitRequired`, `requiredSplitTypes` or the Play splits-required meta-data
- **THEN** the install is refused with a message to build a universal APK
