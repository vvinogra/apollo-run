## Why

An adb server named by this computer's own host name or address counted as another computer, so its
devices were listed as not usable and `run --dry-run` exited 3. And a test with no platform took such
a remote server's Android device before a simulator that could run it.

## What Changes

- This computer's host name, exactly, and its addresses count as this computer.
- The pool leases a device of a remote server only when no other matching device can be leased, and
  leases the roles with a platform first also when `--device` names them.

## Capabilities

### New Capabilities

### Modified Capabilities

- `device-drivers`: which adb server counts as remote, and which device is leased.

## Impact

`packages/devices`. No new connection to another computer.
