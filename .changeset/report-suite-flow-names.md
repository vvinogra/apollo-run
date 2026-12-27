---
'apollo-run': patch
---

Reports now say what a suite and a flow call themselves. `summary.json` gains `suite` (the `name` and `description` of the `--suite` run) and `flows` (those the run's tests call), and `summary.md`, `junit.xml` (testsuite properties) and the report viewer show them. `suiteName` is unchanged.

`apollo-run list` no longer reports false problems when one folder holds more than one kind of file, such as flows kept with the tests or at the workspace root.
