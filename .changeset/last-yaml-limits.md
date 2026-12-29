---
'apollo-run': patch
---

- A segment of a model's base URL path that reads like a key is shown as `***` in `--debug`, config errors and model errors.
- A run without `--platform` or `--device` warns about the steps a test's leased device will refuse.
- `apollo-run list` also checks the flows at the top of a folder that `paths.flows` shares with suites or env files.
- `summary.md` lists the run's warnings.
- Ctrl-C replaces a driver that died before it puts settings back, and prints what it could not clean up.
