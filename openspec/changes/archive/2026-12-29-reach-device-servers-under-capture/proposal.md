# Proposal

## Why

While `--capture-network` is on, the app's requests to `localhost` and `127.0.0.1` go through mitmdump, which
runs on the computer and connects there. A server on the device itself (an app's local web server, another
app's loopback port) cannot be reached, although it works without capture (bead appolo-n2y.12).

## What Changes

- A request for the device's loopback at a port that `adb reverse` does not serve is delivered to that port of
  the device, over an `adb forward` made when the first such request arrives and removed with the device proxy.
- A port `adb reverse` serves goes to the computer's port as before, and is recorded. A forward added after the
  capture started is reached through the device's port, so it works too.
- `10.0.2.2` stays the computer. Loopback stays in the device's proxy, so reversed dev servers are still recorded.
- Behaviour change: a server on the computer that an app reached at `localhost` without `adb reverse`, only
  because capture was on, is no longer reached. Without capture it never was.

The addon asks for a forward with a line on stderr; apollo-run makes it through its adb wrapper and answers in a
private file.

## Capabilities

### Modified Capabilities
- `network-capture`: an app's requests to its device's loopback during capture.

## Impact

`packages/devices` (forwarding a free port, cleanup), `packages/network` (the mitmdump addon, capture, run
capture), `packages/mcp` (host capture), docs.
