## ADDED Requirements

### Requirement: Replay without LLM
A step with a valid cache entry SHALL replay its actions with no model call when every selector is re-found in the live hierarchy and every action passes the agent's action policy. A miss at any action SHALL run the step live from the current screen. Typed secrets SHALL be resolved only for the driver; events and the cache keep placeholders.

#### Scenario: Second run
- **WHEN** a test passed once and nothing changed
- **THEN** the second run makes no model calls for its steps

#### Scenario: Selector not found
- **WHEN** a cached action's element is no longer on screen
- **THEN** the replay stops there and that step runs live

#### Scenario: Secret replayed
- **WHEN** a replayed step types `${secrets.x}`
- **THEN** the device gets the value and events show only the placeholder

#### Scenario: Hidden duplicate
- **WHEN** the cached element is gone and only a hidden or off-screen element with the same selector remains
- **THEN** nothing is tapped and the step runs live

#### Scenario: Cached action the live agent cannot emit
- **WHEN** a cached action has fields or values the live planner never produces (e.g. `launch_app` with permissions) or the live policy refuses
- **THEN** it is not sent and the step runs live

#### Scenario: App build unknown
- **WHEN** the CLI runs with no `app_file` for the run's platform
- **THEN** the cache is written but not read, and one warning says how to enable replay

### Requirement: Record on green
When a test passes, the runner SHALL store each action step's resolved actions under the step's chained key; a test that does not pass SHALL store nothing except self-healed steps. `--no-cache` SHALL neither read nor write the cache; `--update-cache` SHALL not read it and, on a pass, SHALL drop entries past the test's last step. A failed cache write SHALL NOT change the test's result.

#### Scenario: Passing test
- **WHEN** a test passes
- **THEN** its cache file holds one entry per action step that acted, keyed over setup, steps and assertions

#### Scenario: Failing test
- **WHEN** a test fails
- **THEN** nothing is written to the cache, except entries of steps that self-healed before the failure (written after the test)

### Requirement: Self-heal
When a cached step misses, the agent SHALL run that step live and, if it passes, replace only that step's entry under the same key with its replayed and live actions, even if a later step fails. The step carrying the expected-state check SHALL heal only if the `expected_state` assertions after it pass. A step that fails, is cancelled, takes a detour, or whose entry the cache would refuse (a secret value) SHALL leave the old entry. The result SHALL count healed steps.

#### Scenario: Button renamed
- **WHEN** a cached button text changed
- **THEN** only that step calls the model, its entry is replaced, and the next run replays every step

#### Scenario: Later step fails
- **WHEN** a healed step passes and a later step fails
- **THEN** the healed entry is kept and nothing else is written

#### Scenario: Healed step fails live
- **WHEN** a step misses and then fails live
- **THEN** its old entry is kept

#### Scenario: Expected-state assertion fails
- **WHEN** the step carrying the expected-state check misses and passes live, and an `expected_state` assertion then fails
- **THEN** that step's old entry is kept

#### Scenario: Secret in the healed path
- **WHEN** a healed step's actions hold a secret value
- **THEN** nothing is written for it and its old entry is kept

### Requirement: Heal write after the test
Heals SHALL be written after the test's result is reported, in the same bounded write as a green run's recording, so a slow or failed write SHALL NOT change the test's result or time budget. A test stopped by a run cancel SHALL write no heal.

#### Scenario: Slow cache write
- **WHEN** writing a heal takes longer than the test has left
- **THEN** the test's result and duration are those of its steps, and the write is bounded and may land later

#### Scenario: Run cancelled after a heal
- **WHEN** a step heals and the run is cancelled during a later step
- **THEN** nothing is written

### Requirement: Invalidation
Editing a step's text SHALL invalidate that step's cache entry and the entries after it.

#### Scenario: Edited step 3
- **WHEN** step 3 changes
- **THEN** steps 1-2 replay and 3 onward run live

#### Scenario: New app build or screen
- **WHEN** the app version, platform or screen size differs from the recorded run
- **THEN** no cached entry matches and every step runs live

### Requirement: Safe cache store
The cache SHALL store one file per test and platform under `.appolo/cache/`, written atomically and never through a symlink at the file, `.appolo` or `.appolo/cache`. A missing, corrupt or unknown-version file SHALL read as a miss with a warning; a failed write SHALL warn, never an error. A step with a non-replayable action or a resolved secret value SHALL NOT be stored.

#### Scenario: Corrupt cache file
- **WHEN** a cache file is not valid JSON
- **THEN** its steps run live, a warning is shown, and the next green run rewrites it

#### Scenario: Symlinked cache directory
- **WHEN** `.appolo` or `.appolo/cache` is a symlink
- **THEN** every step runs live, one warning is shown, and nothing is written through the link

#### Scenario: Secret typed
- **WHEN** a step types a secret
- **THEN** the cache holds only its `${secrets.x}` placeholder, or no entry for that step
