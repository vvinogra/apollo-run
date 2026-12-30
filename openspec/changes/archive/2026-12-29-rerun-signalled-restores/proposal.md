## Why

A child is in its parent's process group until it has left it, so a signal sent to the group in that
moment still ends it, although the application handles that signal. A second SIGHUP, which a closing
terminal sends a few ms after the first, could end the command that was putting a setting back. The
setting stayed changed, and the run ended with only a warning.

## What Changes

- A command that puts a setting back, cleans up or resets a device, and that SIGHUP, SIGINT or
  SIGTERM ends, is run again.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `security`: a command that puts something back is run again after a stop signal ends it.

## Impact

`packages/security` (`rerunningSignalled`), `packages/devices` (cleanup entries, the capture proxy
reset, the device reset).
