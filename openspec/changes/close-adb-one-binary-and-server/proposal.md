## Why

An audit of every place apollo-run runs `adb`, or a tool that runs `adb`, found that these could
differ from what the rest of the run uses:

- `scrcpy` ran the `adb` of `$ADB`, its own folder or `PATH`, not the one apollo-run resolved from
  `ANDROID_HOME`. Two `adb` versions against one server make the client restart it, which drops
  every forward.
- With an adb server on another computer, `adb forward` opens ports there, but the Android driver
  and `scrcpy` look for them on this computer. Neither said why it failed, and a recording stopped
  early reported success with no video.
- An `env` given to `Adb` decided the path and where the server is, but did not reach the processes.

## What Changes

- `adb` is resolved to a full path, also from `PATH`, and `scrcpy` is told it (`ADB`).
- With a server on another computer, the driver's start and a recording that fail say why.
  Connecting straight to that computer would send the session token, typed secrets and the screen
  unencrypted over the network: not done, awaiting the user's choice.
- Every `adb` process gets the environment the server was judged by.
- The connection to the driver never goes through an HTTP proxy.

## Capabilities

### Modified Capabilities

- `device-drivers`: one `adb` binary and one server, for the driver and for recording.

## Impact

`packages/devices`. No change for a server on this computer, except that `scrcpy` runs apollo-run's
`adb`.
