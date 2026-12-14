<!-- Beads epic: appolo-l6i (`bd show appolo-l6i`); each task below is a child bead. -->

## 1. test-dsl

- [x] 1.1 Schema and loader with line-numbered errors
- [x] 1.2 Env files and secret placeholders (port finalrun #175/#178 scrubbing)
- [x] 1.3 Params expansion
- [x] 1.4 Sub-flows with cycle detection
- [x] 1.5 Suites, tags, platform filters
- [x] 1.6 Unit tests for every rule above

Note: the unit-level secret handling (scoped `SecretVault.forTest`, scrubbing) is done here. Wiring
the vault into driver typing and the log/report sinks was done in the agent-loop epic (runner and
agent integration).

## 2. Found when archiving

- [x] 2.1 `appolo run --suite`, `--tag` and `--exclude-tag`: planRun took them, the CLI had no flags for them. Test: packages/cli/src/cli.test.ts > test-dsl "CLI tag with a suite": --suite smoke --tag fast runs only the tests tagged both; --exclude-tag narrows it too
- [x] 2.2 Without `--platform`, a test whose `platforms:` lists one platform leases only a device of that platform (it could run on any device before). Test: packages/cli/src/cli.test.ts > test-dsl "iOS-only test on Android": skipped with its reason under --platform android, with --device of an Android device, and on a host with no iOS device
- [x] 2.3 "Two rows" end to end through `appolo run`. Test: packages/cli/src/cli.test.ts > test-dsl "Two rows": a test with two params rows runs twice, each row substituted and reported as its own case
- [x] 2.4 Review fixes. `--device` without `--platform` plans the run for the device's platform (as the pool lists it), so a test for the other platform is skipped with its reason instead of "device not found". With neither, a test whose one platform has no device the pool knows of when the run is planned is skipped through the same platform-skip reports (a busy device of it is still waited for); with shards and retries too, and a run left with nothing to run has a problem saying why. Tag filters that leave out every test are a `spec` problem. Tests: packages/cli/src/cli.test.ts > test-dsl "iOS-only test on Android": skipped with its reason under --platform android, with --device of an Android device, and on a host with no iOS device; packages/cli/src/cli.test.ts > a test for a platform with no connected device is skipped with shards and retries too; when every test is, exit 2 with a problem that says why; packages/cli/src/cli.test.ts > a run whose tag filters leave out every test exits 2 with a spec problem that says so
- [x] 2.5 Review fixes. Only a usable device (`leasable`: ready, booting or offline) counts for the no-device skip and for the MCP host-session refusal and acquire_device's free device, so shut-down simulators and unauthorized phones no longer stop the skip; the nothing-to-run problem names only the platforms with no usable device; the listing before the first lease is cancelled with the run; platform-skip wording fits both kinds of skip. Tests: packages/cli/src/cli.test.ts > without a platform, only a device an acquire would lease or wait for counts: an iOS-only test is skipped when every iOS device is shut down, unauthorized or needs action; packages/cli/src/cli.test.ts > a run left with nothing to run names only the platforms that have no usable device; packages/cli/src/cli.test.ts > a cancel while the devices are listed before the first lease cancels the run: no test starts, exit 2; packages/mcp/src/host.test.ts > host-agent: a shut-down simulator or an unauthorized phone is no alternative to the device the host session holds: the run is refused; a booting simulator is one
