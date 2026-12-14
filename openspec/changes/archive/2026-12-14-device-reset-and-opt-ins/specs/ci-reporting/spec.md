## MODIFIED Requirements

### Requirement: Flaky tagging
A test that fails then passes on retry SHALL be reported as flaky, and `--strict` SHALL treat flaky as failed. A test is retried up to its `retries` count (at most 10); `--retries N` (0 to 10) overrides that count for every test. Reports SHALL count the cost and time of every attempt.

#### Scenario: Retry pass
- **WHEN** first attempt fails, second passes
- **THEN** report says flaky and exit code is 0

#### Scenario: What is retried
- **WHEN** a test with retries left ends as a test failure (failed, timeout, its own cost or action limit, a failed setup step)
- **THEN** it runs again with a fresh test budget and device lease, unless the run is cancelled or at its cost limit
- **AND** any other result (an infra or other error, a cancel, a run-limit stop) is not retried

#### Scenario: Retry ends in an infra error
- **WHEN** a retry cannot get a device, or ends in an error that is not a test failure
- **THEN** the earlier failed result is reported, a run problem is added, and exit code is 2

#### Scenario: Device still busy
- **WHEN** a failed attempt leaves a driver call running on the device
- **THEN** the device is released with reset, and the retry leases a device only once that reset is done

#### Scenario: Retries exhausted
- **WHEN** every attempt fails
- **THEN** the last attempt is reported as failed, with the earlier attempts' messages as rerun failures, and exit code is 1

## ADDED Requirements

### Requirement: Device reset after a stopped test
A test attempt that stopped part-way or may have left a driver call running (an error, timeout, cancel, cost or action limit, or a teardown that stopped part-way) SHALL release its device with reset. A pass or a failed verdict SHALL release it without reset. A device whose reset fails, or whose on-device driver cannot be confirmed stopped, SHALL NOT be leased again in that run.

#### Scenario: Timeout
- **WHEN** a test times out
- **THEN** its device is released with reset before any later lease of it

#### Scenario: Failed verdict
- **WHEN** a test fails on an assertion or the agent's verdict
- **THEN** its device is released without reset

#### Scenario: Teardown stopped part-way
- **WHEN** a test passes but its teardown ends in an error
- **THEN** its device is released with reset

#### Scenario: Reset fails
- **WHEN** a device's reset fails, or its driver did not stop
- **THEN** the device is quarantined, a warning naming it is in stderr, summary.json and JUnit, and the exit code does not change for it

#### Scenario: No device left
- **WHEN** every matching device is quarantined and a test waits for one
- **THEN** that test is not run: no device, naming why each reset failed, and exit code is 2

### Requirement: Agent opt-ins with trust rules
`appolo run --allow <names>` and an `allow:` list in the user-level config SHALL grant the agent's opt-ins, named in one list (clear-state, device-settings, biometrics, deep-links, set-permissions, leave-app, other-apps); MCP runs and host mode SHALL read that same `allow:`. An `allow:` in the workspace config, a `--models` file, or a user-level config inside the workspace or its git checkout SHALL grant nothing and SHALL be warned about. The MCP server SHALL NOT take opt-ins from tool input.

#### Scenario: Flag
- **WHEN** a run uses `--allow clear-state`
- **THEN** a `launch_app` with clearState runs, and without it the policy refuses it

#### Scenario: Unknown name
- **WHEN** `--allow` names something not in the list
- **THEN** it is a usage error listing the valid names

#### Scenario: Config in the checkout
- **WHEN** HOME or XDG_CONFIG_HOME points into the git checkout that holds the workspace, or the config is a symlink into it
- **THEN** its `allow:` is ignored with a warning and its models config is untrusted

#### Scenario: Workspace config that does not load
- **WHEN** HOME is in the git checkout and the checkout's `appolo.config.yaml` does not load (`paths: 5`)
- **THEN** the user config is judged against the directory the workspace would be loaded from and the cwd's checkout: its `allow:` grants nothing in a run, host mode or diagnose, with a warning saying why, and its models config is untrusted; outside any checkout it is trusted as before

#### Scenario: Checkout without appolo files
- **WHEN** the cwd is in a git checkout with no `.appolo/` or `appolo.config.yaml` and HOME is inside it
- **THEN** the user config's `allow:` grants nothing, with a warning saying why, and its models config is untrusted; a user config outside the checkout grants its opt-ins

#### Scenario: Home that is a copy of the checkout
- **WHEN** HOME is, or is inside, a copy of the repository without `.git` (a container image): `appolo.config.yaml` in it, its `.appolo/` holding `tests/`, `flows/`, `env/` or `suites/`, or either marker above it, whatever the cwd
- **THEN** a user config under it grants nothing, with a warning, and its models config is untrusted, though `~/.appolo/` alone still makes no workspace; a home whose `.appolo/` holds only user state is trusted

#### Scenario: Legacy mcp.allow
- **WHEN** the user-level config still has an `allow:` map under `mcp:`
- **THEN** it is an error saying the opt-ins moved to the top-level `allow:` list with kebab-case names (`clear_state` is `clear-state`)

#### Scenario: allow in a --models file
- **WHEN** the `--models` file has an `allow:` key
- **THEN** the file still loads as models config, and the `allow:` is ignored with a warning

#### Scenario: MCP tool input
- **WHEN** an MCP run tool call passes `allow`
- **THEN** the call is refused as an unknown argument

#### Scenario: One list for runs and host mode
- **WHEN** the user-level config has `allow: [clear-state, other-apps]`
- **THEN** a run's and a host session's clearState launch both reach the device and a host session may be for another app; the same list in the workspace config grants neither, with a warning

#### Scenario: Unknown name in the config
- **WHEN** the user-level `allow:` names something not in the list
- **THEN** `appolo run`, an MCP run and acquire_device fail with the same message listing the valid names
