## Why

A sweep of earlier audit reports found that a run can still report success for work it did not do: a
check written inside a step is skipped when the step replays from the cache, the check of
`expected_state` could tap or type to make the expected state true, a clean launch without the
clear-state opt-in could pass on old app data, and a narrowed `--last-failed` run forgot the
failures it left out. Bead `appolo-n2y.13`.

## What Changes

- A step that asks to check something is looked at again after its replay, by one model call that
  only looks. A step whose check needs a moment between two of its actions is not cached. The replay
  cache schema version changes, so entries are recorded again once.
- A check only looks: it may wait, and any other action fails the test. In `flash`, `expected_state`
  text is always checked by such a step, never inside the last step of `steps` (one more planner call
  on a live run of a test whose last step is plain language).
- Without the clear-state opt-in, a step that needs cleared app data fails instead of running on the
  old data.
- `summary.json` of a narrowed `--last-failed` run lists the failures it did not rerun (`notRerun`),
  and the next `--last-failed` runs them.
- `--fail-on-no-device` makes a run exit 3 when a test was skipped because no device of its platform
  was connected. Off by default.
- `--verify-expected` has the verifier model judge `expected_state` text in `flash` too. Off by
  default.
- A dry run that found a problem says tests are selected, not that they would run.

Out of scope: the planner prompt and allow rules that pull request 153 edits.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `replay-cache`: written checks on replay.
- `test-dsl`: `expected_state` is judged by a step that only looks.
- `agent-loop`: look-only checks, cleared data without the opt-in, the verifier in flash.
- `ci-reporting`: narrowed reruns keep left-out failures; failing on a test with no device.
- `cli-setup`: the wording of a dry run that is not ready.

## Impact

`packages/agent` (planner verdict, flash loop), `packages/replay` (entry format), `packages/runner`
(run-test, last-failed, summary and its schema), `packages/cli` (two flags), docs and the generate-test
skill. `summary.json` gains an optional field, so `schemaVersion` stays 2.
