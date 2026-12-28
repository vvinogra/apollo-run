# Spec Delta

## ADDED Requirements

### Requirement: A mocked location and added images are removed
When an Android session is released, the driver SHALL remove the mock location provider it added, put the mock location app-op back to what it was before the session set a location, delete the gallery images the session pushed, and put the default image back on an emulator camera the session showed an image to. A session that sets no location SHALL NOT change the app-op. A cleanup that fails SHALL be reported as a release warning. Nothing is restored after a lost lease.

#### Scenario: Location in one test
- **WHEN** a test sets a location and the session is released
- **THEN** the next test on the device does not see the mocked location

#### Scenario: Gallery image in one test
- **WHEN** a test adds an image to the gallery and the session is released
- **THEN** the image is neither in the media library nor on storage

#### Scenario: Camera image in one test
- **WHEN** a test shows an image to the emulator camera and the session is released
- **THEN** the camera shows its default image again

#### Scenario: A phone that refuses appops set
- **WHEN** `appops set` is refused, so a location step fails, and the session is released
- **THEN** the release reports no failure

### Requirement: Emulators attached over the network are recognised
Device discovery SHALL list an Android device whose properties say it is an emulator as an emulator, whatever its serial is. An action that needs the emulator console on a serial that is not emulator-NNNN, and `network: offline` on a serial reached over the network, SHALL be refused; for an emulator the error SHALL say it needs its own emulator-NNNN serial.

#### Scenario: adb connect
- **WHEN** an emulator is attached with `adb connect 127.0.0.1:5555`
- **THEN** it is listed as an emulator, and a fingerprint step on it says it needs the emulator's own serial

### Requirement: A uid-wide app-op override fails a location
On Android, `set_location` SHALL take a uid-wide mock location mode, when there is one, over the package's: unless that mode is `allow` (a stored `default` included), the action SHALL fail, name the mode and say how to clear it.

#### Scenario: Uid mode ignore
- **WHEN** `appops get` reports `Uid mode: MOCK_LOCATION: ignore` and `MOCK_LOCATION: allow`
- **THEN** `set_location` fails and no location is sent to the device
