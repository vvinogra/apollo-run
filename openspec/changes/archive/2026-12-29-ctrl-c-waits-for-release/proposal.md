## Why

A second Ctrl-C while a device was being released exited at once, and the release was left half done.

## What Changes

- A second Ctrl-C waits for a release already under way, within its usual 2 seconds.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: what a second Ctrl-C waits for.

## Impact

`packages/devices` (the device pool).
