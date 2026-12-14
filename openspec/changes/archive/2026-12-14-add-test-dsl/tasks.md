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
- [x] 2.2 Without `--platform`, a test whose `platforms:` lists one platform leases only a device of that platform (it could run on any device before). Test: packages/cli/src/cli.test.ts > test-dsl "iOS-only test on Android": skipped with its reason under --platform android; without --platform it leases only an iOS device
- [x] 2.3 "Two rows" end to end through `appolo run`. Test: packages/cli/src/cli.test.ts > test-dsl "Two rows": a test with two params rows runs twice, each row substituted and reported as its own case
