## Why

- For an adb server on another computer that does not answer, `doctor` advised `adb kill-server`,
  which stops whichever server the variables name.
- `ANDROID_ADB_SERVER_PORT` that is not a number made `doctor` exit with no report.
- A Unix socket (`localfilesystem:`) is on this computer but counted as on another: capture made no
  forward and camera injection was refused.
- MCP `list_devices` called devices behind a server on another computer ready.

## What Changes

- No fix of `doctor` advises restarting a server that counts as remote.
- A bad server port is a failed `adb` check.
- A Unix socket counts as this computer.
- `list_devices` shows such a device as `needs_action` with why; `acquire_device` prefers any other
  and still tries it when there is no other.

## Capabilities

### Modified Capabilities

- `network-capture`: what counts as this computer.
- `cli-setup`: `doctor` and the adb server.
- `mcp-server`: devices of an adb server on another computer.

## Impact

`packages/devices`, `packages/runner`, `packages/mcp`, `packages/network`. No new connection to
another computer.
