## Why

`apollo-run run` did not handle SIGHUP: one sent to it alone ended the process at once and left its drivers' processes running.

## What Changes

- SIGHUP cancels a run as the first Ctrl-C does, and a repeat of it changes nothing.
- A write that fails because the terminal hung up no longer ends the run.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `cli-setup`: what SIGHUP does to a run.

## Impact

`packages/cli` (the run command).
