---
'apollo-run': patch
---

In a folder shared between kinds of files, `apollo-run list` now names as suites only the files with a `tests:` key, and checks the flows (files with a `steps:` key) in the subfolders of a flows folder shared with suites or env files.
