---
'apollo-run': minor
---

More fixes for runs that could report success for work they did not do:

- A step that asks to check something (`Verify ...`, `Tap Next and check ...`) is now looked at again
  when it replays from the cache, with one model call that may only look. A step whose check needs a
  moment between two actions is not cached. Cached entries are recorded again once.
- The check of `expected_state` can no longer tap or type: an action it asks for fails the test. In
  `flash` it is always a step of its own, so a test whose last step is plain language makes one more
  model call on a live run.
- Without `--allow clear-state`, a step that needs cleared app data fails instead of running on the
  old data.
- A narrowed `--last-failed` run keeps the failures it did not rerun (`notRerun` in `summary.json`),
  and the next one runs them.
- New `--fail-on-no-device`: exit 3 when a test was skipped for lack of a connected device.
- New `--verify-expected`: the verifier model judges `expected_state` text in `flash` too.
