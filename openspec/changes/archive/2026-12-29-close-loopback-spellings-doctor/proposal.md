## Why

- A server `adb` is given as `LOCALHOST`, `127.1`, `localhost.`, `2130706433` or `[::1]` is on this
  computer, but counted as on another one: capture left out its forward to the device and camera
  injection was refused.
- `doctor` called the devices of an adb server on another computer ready, though no Android test can
  drive them.

## What Changes

- A host is this computer however it is written, from `-H`, `ADB_SERVER_HOST`,
  `ANDROID_ADB_SERVER_ADDRESS` or a `tcp:` socket.
- `doctor` says those devices cannot be driven, and why, when the server names another computer.

## Capabilities

### Modified Capabilities

- `network-capture`: what counts as this computer.
- `cli-setup`: the Android device check of `doctor`.

## Impact

`packages/devices`, `packages/runner`. The unencrypted direct connection to another computer is not
added.
