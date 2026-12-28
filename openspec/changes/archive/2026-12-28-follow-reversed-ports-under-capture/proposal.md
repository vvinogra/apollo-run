# Proposal

## Why

While `--capture-network` is on, the app's requests to `localhost` and `127.0.0.1` go through mitmdump, which
runs on the computer and connects to the same port there. After `adb reverse tcp:3000 tcp:8081` nothing
listens on the computer's port 3000, so the request answers 502 although it works without capture
(bead appolo-n2y.12).

## What Changes

- When a capture starts, the device's `adb reverse --list` is read. For a forward to another port, mitmdump
  connects to the computer's port the forward names when the app asks for that device port on `localhost`,
  a `127.x` address, `::1` or `0.0.0.0`. The request and `network.har` keep what the app asked for.
- A port with no forward is left as before.

Out of scope: a server running on the device itself. Leaving `localhost` out of the device's proxy would reach
it, but would also stop recording reversed dev servers; that trade-off is not decided, so it stays documented.

## Capabilities

### Modified Capabilities
- `network-capture`: an app's requests to reversed ports during capture.

## Impact

`packages/devices` (reading the forwards), `packages/network` (the mitmdump addon, run capture; used by the
runner and the MCP host capture), docs.
