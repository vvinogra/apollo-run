---
'apollo-run': patch
---

`apollo-run mcp serve` no longer exits on its first SIGINT or SIGTERM as soon as a driver is released, which could cut off a tool still winding down and lose its report. `apollo-run run` whose output reader leaves (`| head -1`) now cancels the run, releases the devices, writes the reports and exits 4, instead of crashing and leaving the driver's runner running. A cancel now ends the `adb` or `simctl` command a driver operation is waiting on, so Ctrl-C is no longer held up by one that hangs there; cleanups and restores still run to their time limits. `wait_for_condition` with `gone` no longer matches on a screen with no element.
