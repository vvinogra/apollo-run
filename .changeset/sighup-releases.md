---
'apollo-run': patch
---

- `apollo-run run` now handles SIGHUP, as when its terminal closes: it cancels the run, releases the devices and writes the reports, as the first Ctrl-C does. It used to end at once and could leave a driver's processes running.
