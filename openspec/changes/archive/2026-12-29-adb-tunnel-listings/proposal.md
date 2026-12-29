## Why

With an adb server reached through a tunnel, listings call its Android devices ready, and the
reason a driver does not answer is cut off in progress lines and `summary.md`. With a remote adb
server, the MCP server counts its device as free where a run's pool would not take it, so a run
waits with nothing saying why.

## What Changes

- `devices`, `run --dry-run`, `doctor` and `list_devices` find a tunneled server with a forward they
  make and remove, and call its devices `needs_action`.
- The error of a driver that does not answer says first what to do.
- `run_tests` and `acquire_device` choose among devices as the pool does.

## Capabilities

### Modified Capabilities
- `cli-setup`: listings and `doctor` with a tunneled adb server.
- `device-drivers`: how a tunneled server is found, and the order of the driver error.
- `mcp-server`: listing, acquiring and refusing with remote or tunneled servers.

## Impact

`packages/devices`, `packages/mcp`, `packages/runner`, `packages/cli`, docs.
