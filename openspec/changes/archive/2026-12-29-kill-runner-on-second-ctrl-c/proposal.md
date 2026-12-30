## Why

A runner that is slow to exit on SIGTERM got SIGKILL after 2 s, or 5 s for `xcodebuild` on a physical iPhone. The run exits 2 s after a second Ctrl-C, so the runner stayed running.

## What Changes

- After a second Ctrl-C the runner and port-forward processes get 300 ms after SIGTERM, then SIGKILL.
- Any of them still running when the run exits gets SIGKILL first.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: what a second Ctrl-C does to the processes a driver runs.

## Impact

`packages/devices` (process helpers, signal cleanup, drivers), `packages/cli` (exit path).
