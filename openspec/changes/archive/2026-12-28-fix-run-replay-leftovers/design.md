## Context

`flash` judged `expected_state` inside the last step of `steps` by adding "verify, observe only" to
its goal. Nothing held the model to that, and the step's own actions could not be told from the
check's. A replay ran a step's actions and returned passed, whatever its text asked to check.

## Decisions

- **Look-only mode in the agent loop.** The loop refuses every intent but a wait when asked to only
  look. A prompt instruction alone was what failed. Scrolling is refused too: it changes the screen a
  check is meant to judge.
- **The planner says whether a goal holds a check.** Its `done` verdict carries `checks: none | now |
  earlier`. Guessing from the step text would miss phrasings and catch too much. A model that omits
  the field reads as `none`, which keeps the old behaviour for that step. Entries recorded before
  have no flag, so the cache schema version is raised.
- **Flash always checks `expected_state` in its own step.** It costs one more planner call on a live
  run when the last step is plain language. No opt-in can close the false pass, so this is the
  default. The last step's cache key still holds the expected text, so editing it invalidates.
- **The check is shown what the last action produced**, as `pro`'s verifier is: the screens before
  and after it, with the same rule for a short-lived message. A step of its own runs after the last
  step's final planner call, by which time a toast is often gone. Appending the check to the acting
  step again would bring the false pass back. The cost is one more screenshot in that call.
- **`--verify-expected` reuses that step** with the `pro` profile: planner to look, verifier to judge.
- **`notRerun` in `summary.json`** instead of copying old results into `tests`: totals, JUnit and the
  exit code describe the run that happened. The field is optional, so `schemaVersion` stays 2.
- **A new flag for a skip with no device.** `--strict` is about flaky tests; changing its meaning
  would turn green runs red.

## Risks

- A replayed `Verify ...` step now costs a model call, and needs a model at replay time.
- A check that used to scroll to find its value now fails; the step before it has to scroll.
