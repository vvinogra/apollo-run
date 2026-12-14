<!-- Beads: appolo-gmd.2 (device reset), appolo-va1.10 (opt-ins). -->

## 1. Device reset (appolo-gmd.2)
- [x] 1.1 `needsDeviceReset`: reset after an error, timeout, cancel, cost or action limit, an unsettled step and a teardown that stopped part-way; not after a pass or a failed verdict
- [x] 1.2 runSuite awaits the release before the worker leases again, so a retry starts on a reset device
- [x] 1.3 `runFromOptions` releases with `pool.release(driver, { reset })`; a failed reset quarantines the device, a cleanup error is a warning
- [x] 1.4 Devices: an instrumentation or XCTest runner that did not stop turns a reset into `DeviceResetError`
- [x] 1.5 The quarantine is a run warning in summary.json and JUnit, without changing the exit code
- [x] 1.6 Tests: runner (action limit, teardown, runner error), devices (fakes for a stuck driver), CLI (quarantine, `--shards 2` on one device whose reset fails, reports)

## 2. Agent opt-ins (appolo-va1.10)
- [x] 2.1 `--allow <names>` in the CLI; names, policy and the user-level config's `allow:` in `@appolo/runner`, passed as `RunFromOptions.allow`
- [x] 2.2 Trust: the workspace config, a `--models` file and a user-level config in the workspace or its git checkout (or a symlink into it) cannot grant opt-ins; each is a warning
- [x] 2.3 MCP: no opt-in from tool input; runs get the user-level config's `allow:`
- [x] 2.4 Tests: CLI (flag, user config, workspace config, `--models` file, HOME and XDG_CONFIG_HOME in the checkout, directory symlink), MCP (an `allow` argument is refused)
- [x] 2.5 One list for runs and host mode (appolo-n72.8): `other-apps` joins `ALLOW_NAMES`; the MCP host mode reads the same `allow:` (no `mcp.allow`); tests: one config grants both, the workspace config neither, names validated once
- [x] 2.6 Review fixes: without a loadable workspace the user config is judged from where it would be loaded (run, host mode, diagnose, doctor); host log names where `allow:` came from; a legacy `mcp.allow` says where the list moved
