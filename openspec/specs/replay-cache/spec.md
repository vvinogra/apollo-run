# replay-cache Specification

## Purpose

The replay cache stores the resolved actions of each passing test's steps under keys that chain the step texts with the test, platform, app build and screen size, and replays their actions on later runs with no model call: each cached target is re-found on the live screen (visible, at least 4x4 screen units (px on Android, pt on iOS) on the screen, every stored id, text, label and hint matching, and a target with no text or label holding the recorded point) and every action passes the live agent's policy, so a step that changed, or whose target is gone or renamed, runs live from where the replay stopped and heals only its own entry. A bad, stale or unwritable cache never fails a test or stores a secret value.

## Requirements

### Requirement: Replay without LLM
A step with a valid cache entry SHALL replay its actions with no model call when every selector is re-found in the live hierarchy and every action passes the agent's action policy. A miss at any action SHALL run the step live from the current screen. Typed secrets SHALL be resolved only for the driver; events and the cache keep placeholders.

#### Scenario: Second run
- **WHEN** a passing test whose steps ask for no check and which has no `expected_state` text runs again unchanged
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

#### Scenario: Sliver of the target
- **WHEN** the cached element shows less than 4x4 screen units (px on Android, pt on iOS) of itself on the screen (e.g. a row scrolled to the list's edge)
- **THEN** nothing is tapped and the step runs live, where a grounding on that sliver is an error too

#### Scenario: Cached action the live agent cannot emit
- **WHEN** a cached action has fields or values the live planner never produces (e.g. `launch_app` with permissions) or the live policy refuses
- **THEN** it is not sent and the step runs live

#### Scenario: App build unknown
- **WHEN** the CLI runs with no `app_file` for the run's platform
- **THEN** the cache is written but not read, and one warning says how to enable replay

### Requirement: Keys nothing was seen to take
Typing or a key that the driver says nothing was seen to take SHALL be a replay miss at that action, although it was sent: the live agent SHALL be told so and judge the screen, and the step's entry SHALL NOT be healed.

#### Scenario: Keys nothing was seen to take
- **WHEN** a replayed step types where nothing is seen to take the keys
- **THEN** nothing more is replayed, and the step passes only if the live agent says so

#### Scenario: Keys that used the last action
- **WHEN** such typing used the last action the step or the test may take
- **THEN** the live agent still gets a turn to judge the screen, and acts no more

### Requirement: Record on green
When a test passes, the runner SHALL store each action step's resolved actions under the step's chained key; a test that does not pass SHALL store nothing except self-healed steps. `--cache off` SHALL neither read nor write the cache; `--cache update` SHALL not read it and, on a pass, SHALL drop entries past the test's last step. A failed cache write SHALL NOT change the test's result.

#### Scenario: Passing test
- **WHEN** a test passes
- **THEN** its cache file holds one entry per action step that acted, keyed over setup, steps and assertions

#### Scenario: Failing test
- **WHEN** a test fails
- **THEN** nothing is written to the cache, except entries of steps that self-healed before the failure (written after the test)

### Requirement: Self-heal
When a cached step misses, the agent SHALL run that step live and, if it passes, replace only that step's entry under the same key with its replayed and live actions, even if a later step fails. The step carrying the expected-state check SHALL heal only if the `expected_state` assertions after it pass. A step that fails, is cancelled, takes a detour or holds a secret value SHALL NOT heal: its old entry stays unless the test passes (Record on green). The result SHALL count healed steps.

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
- **WHEN** a healed step's actions hold a secret value and the test does not pass
- **THEN** nothing is written for it and its old entry is kept

#### Scenario: Refused step in a passing test
- **WHEN** a step misses, passes live with a detour or a secret value in its actions, and the test passes
- **THEN** it does not heal, and the green run's recording removes its old entry

### Requirement: Heal write after the test
Heals SHALL be written after the test's result is reported, in the same bounded write as a green run's recording, so a slow or failed write SHALL NOT change the test's result or time budget. A test that times out or reaches a cost limit after a heal was queued SHALL still write it. A test during which the run is cancelled, at any point up to the write (teardown included), SHALL write no heal.

#### Scenario: Slow cache write
- **WHEN** writing a heal takes longer than the test has left
- **THEN** the test's result and duration are those of its steps, and the write is bounded and may land later

#### Scenario: Run cancelled after a heal
- **WHEN** a step heals and the run is cancelled during a later step
- **THEN** nothing is written

#### Scenario: Run cancelled during teardown
- **WHEN** a step heals, a later step fails, and the run is cancelled during teardown
- **THEN** nothing is written

#### Scenario: Timed out after a heal
- **WHEN** a step heals and the test then times out
- **THEN** the heal is written

### Requirement: Invalidation
Editing a step SHALL invalidate that step's cache entry and the entries after it, whatever its kind: the text of a plain-language step, an `assert:`, a `remember` or a `device:` step. An image a `device:` step names SHALL count by the path the test writes, so that two checkouts of a test share entries.

#### Scenario: Edited step 3
- **WHEN** step 3 changes
- **THEN** steps 1-2 replay and 3 onward run live

#### Scenario: New app build or screen
- **WHEN** the app version, platform or screen size differs from the recorded run
- **THEN** no cached entry matches and every step runs live

#### Scenario: Edited device step
- **WHEN** `device: { network: offline }` is changed to `online`
- **THEN** the steps after it run live

### Requirement: Safe cache store
The cache SHALL store one file per test and platform under `.apollo/cache/`, written atomically and never through a symlink at the file, `.apollo` or `.apollo/cache`. A missing, corrupt or unknown-version file SHALL read as a miss with a warning; a failed write SHALL warn, never an error. A step with a non-replayable action or a resolved secret value SHALL NOT be stored.

#### Scenario: Corrupt cache file
- **WHEN** a cache file is not valid JSON
- **THEN** its steps run live, a warning is shown, and the next green run rewrites it

#### Scenario: Symlinked cache directory
- **WHEN** `.apollo` or `.apollo/cache` is a symlink
- **THEN** every step runs live, one warning is shown, and nothing is written through the link

#### Scenario: Secret typed
- **WHEN** a step types a secret
- **THEN** the cache holds only its `${secrets.x}` placeholder, or no entry for that step

### Requirement: Steps that use step memory run live
A step that kept a value for later steps, and a step that was given one, SHALL NOT be stored in the replay cache, and a passing run SHALL drop an entry it had. A step that was given one SHALL NOT be looked up, and SHALL be counted and reported as a miss. Replaying actions makes no model call: it would keep nothing and could not use what was kept. What the check after a cache hit keeps SHALL NOT drop the entry that was replayed.

#### Scenario: Second run of a test that remembers a value
- **WHEN** a test passed once, its second step having kept a value
- **THEN** the next run replays the first step and runs the second and every later one with the model

#### Scenario: The value changes between runs
- **WHEN** the screen shows another value on the next run
- **THEN** later steps are told the new value, and nothing of the old one is typed or compared

### Requirement: The last action step heals only after the expected state was checked
When `expected_state` has text, the last action step of `steps` SHALL heal only if the expected-state check and the `expected_state` assertions pass, also when the check is a step of its own after it.

#### Scenario: A wrong action caught by the check-only step
- **WHEN** `steps` ends with an `assert:` or `device:` step, the last action step misses, runs live and does the wrong thing, and the check fails
- **THEN** nothing is healed, the old entry stays and the next run runs that step live again

#### Scenario: The check-only step acts
- **WHEN** the check-only step asks for an action other than a wait
- **THEN** nothing is done on the device, the test does not pass and nothing is healed

#### Scenario: A failing check after replayed steps
- **WHEN** steps were replayed from the cache and the check-only step fails
- **THEN** its message says so and suggests `--cache update`

### Requirement: A written check is made again on replay
A step whose text asks to check, verify or wait to see something SHALL NOT pass on replay on its actions alone. When all of the check can be seen at the end of the step, the entry SHALL say so, and a replay SHALL ask the model to look at the screen after the replayed actions; that answer SHALL be the step's verdict. When part of the check could only be seen between two of the step's actions, the step SHALL NOT be stored and SHALL run live every time.

#### Scenario: A check inside an action step
- **WHEN** `Tap Next and check the count is 1` passed once, the app now shows 5, and the test runs again
- **THEN** the tap is replayed, the model looks at the screen, and the test fails

#### Scenario: A Verify step that only waited
- **WHEN** a `Verify ...` step passed after one wait and the test runs again
- **THEN** the screen is looked at by the model, and a wrong value fails the test

#### Scenario: A check between two actions
- **WHEN** a step checks a toast and then taps on
- **THEN** the step is not cached, and the next run runs it live

#### Scenario: A step that only acts
- **WHEN** a step asks for no check and `expected_state` is not judged with it
- **THEN** its replay makes no model call

### Requirement: The look at a replayed step
The look SHALL be shown the screens around the last replayed action other than a wait, with those seen around the waits after it, as the check after the last step is, and what it writes down SHALL NOT count as a value the step kept. A wait made live after a replay stopped SHALL add to those screens.

#### Scenario: A toast from a replayed action
- **WHEN** a replayed step shows a toast that is gone when the look is made
- **THEN** the look is shown the screen with the toast

#### Scenario: A wait after the replay stopped
- **WHEN** a replayed tap shows a toast, the replay then misses, and the live turn waits until the toast is gone
- **THEN** the check is still shown the toast as one from after that tap

#### Scenario: The look writes a value down
- **WHEN** the look at a replayed step answers with something to keep
- **THEN** the later steps still replay

### Requirement: An absent replay target is looked for again
When no element of the screen matches a cached action's selector, replay SHALL observe again for about 2.5 s before it misses. It SHALL go on only when a later screen passes the same checks and the selector is re-found on it.

#### Scenario: A dialog that draws late
- **WHEN** the button of a permission dialog draws after the screen was judged settled
- **THEN** the replay taps it once it is there

#### Scenario: Gone for good
- **WHEN** the target does not come back
- **THEN** nothing is tapped and the step runs live
