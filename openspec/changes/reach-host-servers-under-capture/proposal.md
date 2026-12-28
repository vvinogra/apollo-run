# Proposal

## Why

An Android emulator reaches a server on the computer at `10.0.2.2`, which apps under test often use for a local
dev server. With `--capture-network` the request goes to mitmdump, which runs on the computer, where `10.0.2.2`
is not itself: the request times out, so capture breaks the app it records (bead appolo-n2y.11).

## What Changes

- For an Android emulator, mitmdump connects to `127.0.0.1` when the app asks for `10.0.2.2`. The request and
  `network.har` keep `10.0.2.2`, and HTTPS is still passed through unchanged.
- A physical device is not affected: `10.0.2.2` there is some other machine.

Out of scope: `localhost` on the device. It goes through the proxy to the computer's `localhost` at the same
port, so `adb reverse` to a different port and a server on the device itself do not work during capture.

## Capabilities

### Modified Capabilities
- `network-capture`: an emulator app's requests to the computer during capture.

## Impact

`packages/network` (the mitmdump addon, run capture; used by the runner and the MCP host capture), docs.
