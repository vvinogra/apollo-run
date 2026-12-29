## Why

Two faults are left in how the adb server is chosen:

- `scrcpy` runs `adb` itself and gets no `-H` or `-P`, so with `ADB_SERVER_HOST`, or `ADB_SERVER_SOCKET` plus `ANDROID_ADB_SERVER_PORT`, a screen recording asks another server than the rest of the run.
- `ADB_SERVER_SOCKET=tcp:0.0.0.0:<port>` counts as another computer, although it reaches this one.

## What Changes

- `scrcpy` is given what `-H` and `-P` say in `adb`'s own variables, without `ADB_SERVER_SOCKET`.
- A `tcp:0.0.0.0:` socket counts as this computer.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: the adb server a screen recording asks.
- `network-capture`: which adb servers are on another computer.

## Impact

- `packages/devices`: `Adb`, `AndroidDriver.startRecording`, `ScreenRecording`.
