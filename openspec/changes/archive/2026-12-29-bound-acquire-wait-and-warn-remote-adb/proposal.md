## Why

Three limits are left by earlier fixes:

- `acquire_device` waits for a device another process has locked as long as it lets a driver start: 480 seconds when it may lease an iOS simulator.
- It sends no progress, so a client with its own shorter request timeout cancels a slow start.
- With adb's server on another computer, a capture sends the app's own `localhost` requests to the computer running apollo-run, where another server may answer, and says nothing.

## What Changes

- `acquire_device` waits at most 180 seconds for a device, and counts the time its driver may take to start from when it holds the device.
- `acquire_device` sends progress notifications when the client asked for them.
- A capture through an adb server on another computer warns: `run --capture-network` on stderr, a host session in the `acquire_device` and `get_network_requests` results.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `mcp-server`: the limits of `acquire_device`, and its progress.
- `network-capture`: the warning for an adb server on another computer.

## Impact

- `packages/devices`: `LocalDevicePool.acquire` takes a `startSignal` option; `Driver.remoteAdbServer`.
- `packages/mcp`: `acquire_device`, the host session's capture notes.
- `packages/network`, `packages/runner`: the capture's warning.
