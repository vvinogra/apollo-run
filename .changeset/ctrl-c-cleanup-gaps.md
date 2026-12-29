---
'apollo-run': patch
---

- Ctrl-C during a run releases what needs no driver while a dead one is replaced, and a second Ctrl-C ends that wait.
- A cleanup that fails on Ctrl-C during a run is reported once.
- The warnings about steps a run's platform refuses are in `summary.json`, `junit.xml` and `summary.md`.
- `apollo-run list` finds a broken flow in a shared folder that starts with a byte order mark or quotes its `steps` key.
