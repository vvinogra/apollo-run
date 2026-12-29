---
'apollo-run': patch
---

- `apollo-run run` with piped output, as `| tee run.log`, no longer crashes on Ctrl-C or SIGTERM. The signal ends the reader too, so the next write failed: the run exited 1 and could leave a driver's processes running.
