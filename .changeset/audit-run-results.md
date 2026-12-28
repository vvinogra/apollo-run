---
'apollo-run': minor
---

Fixes for runs that could report success for work they did not do:

- A `device: push` step now goes to the app id of the leased device's platform, also without
  `--platform`.
- `--last-failed` runs tests that were skipped because no device was connected, ends a test that had
  not passed and has no device as an error instead of skipping it, and finds `params` rows by their
  values. `summary.json` marks such skips `noDevice: true`.
- A failing teardown step no longer skips the rest of teardown, and a failed teardown is a warning
  on stderr and in `summary.json` and `junit.xml`.
- `expected_state` text is now judged after all of `steps`, also when they end with `device:`,
  `assert:` or `remember:`. Such a test makes one more model call on a live run. A check that fails
  keeps the last action step's cached actions from being replaced, and with no actions left it
  judges without acting.
- `--dry-run` is not ready (exit 3) when an app build cannot be installed or the artifacts
  directory cannot be written.
- A `remember` selector may name a secret. Editing a `device:` step invalidates the replay cache of
  the steps after it, so entries after a `device:` step are recorded again once.
- `--debug` and model errors no longer print the credentials in a provider's base URL.
- Reports no longer hold absolute or `../..` paths when the artifacts directory is behind a symlink.
