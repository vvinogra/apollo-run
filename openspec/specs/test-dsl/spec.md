# test-dsl Specification

## Purpose

The test DSL is the YAML format of apollo tests: one schema-checked file per test with tags, platforms, params rows, budgets, retries and setup, steps, expected state and teardown made of natural-language steps, `assert:` blocks and reusable `flow:` calls. Env files supply app ids, variables and secrets, which reach the device only when typed and appear everywhere else as placeholders; suites, tags and platforms select what a run executes.

## Requirements

### Requirement: Test file schema
The loader SHALL validate every test file against one Zod schema and report the file, line and field of each error.

#### Scenario: Invalid field
- **WHEN** a test has `retries: -1`
- **THEN** the loader rejects the file and names `retries` and its line

### Requirement: Data-driven tests
A test with `params` SHALL run once per row, with `${params.x}` substituted, and each row SHALL be reported as its own test case.

#### Scenario: Two rows
- **WHEN** a test has two params rows
- **THEN** two results appear, named with the row values

### Requirement: Reusable flows
A step `flow: <name>` SHALL inline the named flow file with its `with:` values, and a flow SHALL NOT include itself directly or indirectly.

#### Scenario: Cycle
- **WHEN** flow A calls B and B calls A
- **THEN** the loader fails with the cycle path

### Requirement: Secret placeholders
Secrets SHALL be resolved only when text is typed on the device, and SHALL never appear in prompts, logs, reports or screenshots metadata.

#### Scenario: Typing a password
- **WHEN** a step enters `${secrets.password}`
- **THEN** the prompt shows the placeholder and the device receives the real value

#### Scenario: Secret the test does not reference
- **WHEN** text typed for a test contains `${secrets.other}` and the test never references `other`
- **THEN** typing fails instead of resolving the secret

#### Scenario: Unset secret not used by the run
- **WHEN** an env declares a secret whose environment variable is unset and no selected test references it
- **THEN** the run is not failed by that secret

### Requirement: Tag and platform filters
The runner SHALL select tests by `--tag`, `--exclude-tag` and platform, and skip tests whose `platforms` exclude the device: the platform `--platform` names, else that of the device `--device` names. A run left with no test to run SHALL say why.

#### Scenario: iOS-only test on Android
- **WHEN** a test lists `platforms: [ios]` and the device is Android (`--platform android`, or `--device` naming an Android device)
- **THEN** the test is reported as skipped, with its reason, on stdout and in `junit.xml`, `summary.json` and `summary.md`, and it does not change the exit code

#### Scenario: CLI tag with a suite
- **WHEN** a suite selects tests tagged `smoke` and the run also passes `--tag fast`
- **THEN** only tests tagged both `smoke` and `fast` run

#### Scenario: Tags that match no test
- **WHEN** `--tag nosuch` leaves out every test the run would select
- **THEN** exit code is 2, an error on stderr (code `no_test_matched`) names the filter and how many tests it left out, and nothing is written

### Requirement: Platform with no device
Without `--platform` and `--device`, a test whose `platforms` lists one platform SHALL run only on a device of it, and SHALL be skipped as for `--platform` when the device pool lists no usable device of that platform when the run is planned. A usable device is one a lease takes or waits for: ready, booting or offline, busy or not; a shut-down simulator, an unauthorized or needs-action device, or one the pool quarantined is not. A cancel during that listing SHALL cancel the run.

#### Scenario: iOS-only test with no iOS device
- **WHEN** a test lists `platforms: [ios]`, the run names neither a platform nor a device, and the device pool knows only Android devices
- **THEN** the test is reported as skipped as for `--platform android`, with a reason that says no iOS device is connected, and it does not change the exit code
- **AND** when every selected test is skipped so, no test runs, exit code is 3 and a problem (code `no_usable_device`) says why, naming only the platforms with no usable device

#### Scenario: Only shut-down simulators
- **WHEN** a test lists `platforms: [ios]`, the run names neither a platform nor a device, and every iOS device the pool lists is a shut-down simulator or an unauthorized phone
- **THEN** the test is skipped as when no iOS device is listed, with a reason that names why none is usable and what to do (boot the simulator, trust the phone)
- **AND** the reason names at most three devices, by id and never by name, and suggests `--platform android` only when an Android device is usable

#### Scenario: Booting simulator
- **WHEN** the only iOS device is a simulator that is still booting when the run is planned
- **THEN** the iOS-only test waits for it and runs there

### Requirement: App id from the build
When an env file names a build (`app_file.<platform>`) but no app id (`app.<platform>`), `apollo-run run` and the MCP host session SHALL use the id the build holds: an APK's package name, an `.app` or `.ipa`'s bundle id. A build that cannot be read SHALL leave the id unset with a warning that says why.

#### Scenario: Flutter build without app id
- **WHEN** an env file sets `app_file.ios` to a Flutter `Runner.app` and no `app.ios`
- **THEN** the run and a host session use the bundle id in its `Info.plist`
