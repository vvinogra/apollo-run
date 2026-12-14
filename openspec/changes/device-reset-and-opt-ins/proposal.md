## Why
A test that stopped part-way (a timeout, a cancel, a cost or action limit, any error) can leave a driver call running or the app in an unknown state, yet the device went to the next test, or retry, as it was. And the agent's opt-ins (clearing app data, device-wide settings, biometrics, deep links, permissions, leaving the app) could only be set by code, not by the person running the tests, with no rule for which config may grant them.

## What Changes
- runSuite releases a device with reset after an attempt that stopped part-way or left a driver call running, and after a teardown that stopped part-way; not after a pass or a failed verdict. A retry leases a device only once that reset is done (beads appolo-gmd.2).
- A failed reset, or an on-device driver (Android instrumentation, iOS XCTest runner) that could not be confirmed stopped, quarantines the device for the pool's lifetime. The run goes on with the other devices; a test left with no device is `not run: no device`, naming why. The quarantine is a run warning in summary.json (`problems`) and JUnit (`<system-err>`); it does not change the exit code by itself.
- `appolo run --allow <names>` and an `allow:` list in the user-level config grant the agent's opt-ins (beads appolo-va1.10). The same list, defined once, is what the MCP server's runs and its host mode read (`other-apps` is host mode's; beads appolo-n72.8). An `allow:` in the workspace config, in a `--models` file, or in a user-level config inside the workspace or its git checkout grants nothing and is warned about. The MCP server takes no opt-in from tool input.
- A config file anywhere in the git checkout that holds the workspace is untrusted (models config, `allow:`, MCP limits).

## Out of scope
- Keeping a quarantine across processes: a later `appolo run` may lease a device an earlier run quarantined (the pool's lock is per lease, not per device health).
- A per-test reset option in the YAML DSL.
- iOS real devices: `IosDeviceDriver` still ignores a failed `devicectl` stop of a leftover runner, so it does not quarantine the device.

## Capabilities

### Modified Capabilities
- `ci-reporting`

## Impact
- `packages/runner` (`needsDeviceReset`, `runFromOptions`, `allow.ts`, `models-config.ts`, reports), `packages/devices` (`DriverStopError`), `packages/cli` (`--allow`), `packages/mcp` (run status `problems[].warning`).
