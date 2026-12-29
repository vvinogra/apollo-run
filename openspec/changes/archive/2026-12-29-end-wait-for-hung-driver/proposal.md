## Why

A second Ctrl-C during `apollo-run run` ended the wait for a dead driver's replacement, but not for a driver that hangs: the run exited while the cleanup still waited, and could leave the runner and port forward running.

## What Changes

- A second Ctrl-C waits at most 1 s more for what the cleanup has under way, then stops the driver and releases the rest.
- The settings that stayed changed, and what had failed before, are printed.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: how long Ctrl-C waits for a driver.

## Impact

`packages/devices` (base driver).
