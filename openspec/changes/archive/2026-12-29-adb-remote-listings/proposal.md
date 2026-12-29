## Why

- `apollo-run devices` and `run --dry-run` still called devices behind an adb server on another
  computer ready, which `doctor` and the MCP `list_devices` no longer do.
- An `adb` command that timed out said only `failed (-1)`.

## What Changes

- Both show such a device as `needs_action` with why; the dry run counts it as not usable. A run
  still leases it, since the server's name may reach this computer.
- One rule for every listing, so `list_devices` shows a booting or offline one the same way.
- An `adb` command that timed out says so.

## Capabilities

### Modified Capabilities

- `cli-setup`: `devices` and the dry run.
- `mcp-server`: devices of an adb server on another computer.
- `device-drivers`: the error of an `adb` command.

## Impact

`packages/devices`, `packages/cli`, `packages/runner`, `packages/mcp`. No new connection to another
computer.
