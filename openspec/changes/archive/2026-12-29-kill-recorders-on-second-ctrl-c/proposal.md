## Why

A second Ctrl-C killed the runners still running before the exit, but not screen recorders or log streams. One that is slow to stop, or that the cleanup had not reached, stayed running.

## What Changes

- Every process a driver spawns is killed before the run exits, if it is still running.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: which processes a second Ctrl-C leaves none of.

## Impact

`packages/devices` (drivers).
