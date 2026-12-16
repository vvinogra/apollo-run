## Why
A step could never take more than 25 device actions unless the run's config said otherwise, whatever the test's own `max_actions` was. A one-step test that asked for 60 actions stopped at 25 with "max actions (25) reached". The AndroidWorld benchmark run hit this on 6 of its 116 tasks: each task is one step, and the longer ones need more than 25 actions.

## What Changes
- For a test with a single agent step and its own `max_actions`, that step's limit is the built-in 25 raised to the test's action total (after caps), unless the run's configuration sets a per-step limit. Caps still clamp it.
- Nothing changes for tests with several agent steps (each keeps 25, so one stuck step cannot use up the whole test), without `max_actions`, or with one of 25 or less.

## Impact
- `packages/runner` (`resolveTestBudget`) and its tests.
- Spec: `run-budgets`, new requirement "Per-step limit follows the test's max_actions".
