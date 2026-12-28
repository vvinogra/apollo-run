## Why

An audit of release 0.2.1 found that a run can report success for work it did not do: an iOS push
step goes to the Android app id and passes, `--last-failed` exits 0 after tests that got no device,
a failed teardown leaves no trace in the reports, and `expected_state` is judged before later steps
have run. Bead `appolo-n2y.1`.

## What Changes

- Each leased device is given the app id of its own platform, with or without `--platform`.
- `--last-failed` runs tests that got no device again (`summary.json` marks them `noDevice`), ends a
  test that had not passed and now has no device as an error instead of skipping it, and picks
  params rows by their values.
- Every teardown step runs even after one failed; a failed teardown is a warning in the problems,
  `summary.json`, `junit.xml` and on stderr. The verdict and exit code do not change.
- **BREAKING** `expected_state` text is judged after all of `steps`: with the last step when that is
  a plain-language step, else in a check-only step after them (one more model call for such tests).
- `--dry-run` is not ready when a build in `app_file` cannot be read or has another app id, or the
  artifacts directory cannot be made.
- A `remember` selector may name a secret. A `device:` step is part of the replay cache key.
- `--debug` prints a provider's base URL without user, password, query or fragment.
- Artifact paths stay under the artifacts directory as given, also when it is behind a symlink.
- The help and README say which all-skipped runs exit 2 and which exit 3.

Out of scope: exit codes of ordinary runs with skipped tests; the other audit items (network
capture, iOS driver, YAML validation, CLI surface, agent actions, docs), which other beads hold.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `ci-reporting`: what `--last-failed` runs, how it treats a missing device, the `noDevice` mark.
- `run-budgets`: teardown runs every step and a failed one is reported.
- `cli-setup`: dry-run checks of the app build and artifacts directory; base URLs in debug lines.
- `test-dsl`: the app id of a leased device; when `expected_state` text is judged.
- `multi-device`: secrets in a `remember` selector; `${memory.x}` in `expected_state` text.
- `environment-actions`: device steps in the replay cache key.
- `replay-cache`: invalidation covers device steps.

## Impact

`packages/runner` (run planning, last-failed, run-test, run-suite, reports, dry run, recorder),
`packages/spec` (memory check, image step), `packages/providers` (URL masking), `packages/cli`
(help, README), docs. `summary.json` gains an optional field, `schemaVersion` stays 2. Replay cache
entries after a `device:` step, and of the last action step of a test whose `expected_state` text
now moves to a check-only step, are recorded again on the next run.
