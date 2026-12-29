## Why

Three faults are left:

- An adb server on another computer named by `ANDROID_ADB_SERVER_ADDRESS` is taken for a local one, so a capture sends the app's own `localhost` requests to a port the remote adb chose.
- `wait_for_condition` with `gone` matches on a screen read only in part that does not show the element, where `assert: not_visible` gives no verdict.
- `install_app` sends no progress, so a client with a shorter request timeout cancels a long install.

## What Changes

- apollo-run reads `ANDROID_ADB_SERVER_ADDRESS` as `adb` does, and treats a server it names elsewhere as on another computer.
- A screen read only in part never matches `gone`; a `gone` wait that times out on one says so.
- `install_app` sends progress notifications when the client asked for them.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `mcp-server`: what `gone` matches, and the progress of `install_app`.
- `network-capture`: which adb servers are on another computer.

## Impact

- `packages/devices`: `Adb.remoteServer`.
- `packages/mcp`: `wait_for_condition`, `install_app`.
