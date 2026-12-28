## Why

An app that hangs as it starts keeps XCTest inside the launch: the call times out and the runner answers nothing until the driver is disposed. Launching an app that is not installed reports a lost driver connection. A runner that is restarted forgets the locale it was told and what the appearance and orientation were before it changed them.

## What Changes

- An iOS launch that does not return in time stops the app and replaces the runner.
- A launch of an app that is not installed says so.
- An `act_on_device` call that launches an app is given longer, so that the recovery runs.
- The runner keeps the locale, and the appearance and orientation from before, for its session across a restart.

## Capabilities

### Modified Capabilities

- `device-drivers`: how the iOS driver recovers from a launch and what a restart keeps.

## Impact

`drivers/ios`, `packages/devices` and the call limit in `packages/mcp`.
