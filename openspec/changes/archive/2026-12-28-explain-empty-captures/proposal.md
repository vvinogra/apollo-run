# Proposal

## Why

Network capture can record nothing, or fail, without saying why (bead appolo-n2y.18): an app that ignores the system
proxy (Dart's and Flutter's `HttpClient`) is not seen; a run without `--platform` lets a test land on an iOS device,
which then ends as an error that a dry run never mentioned; and the run fails outright when the port picked on the
computer is already in use on the device. CI also never ran the real mitmdump.

## What Changes

- A capture that recorded no request says that the app may ignore the system proxy: at the end of a run, in the
  report's Network panel and in `get_network_requests`.
- A run or dry run with capture that can put a test on an iOS device warns before it starts. The messages name a
  simulator only for a simulator.
- A port the Android device already uses is replaced by another, up to three tries.
- CI installs a pinned mitmproxy, and the emulator job captures one request of the sample app.

## Capabilities

### Modified Capabilities
- `network-capture`: what an empty capture says, iOS in a capture run, a port taken on the device.

## Impact

`packages/network`, `packages/runner`, `packages/mcp`, `packages/report-web`, the sample app, both CI workflows.
