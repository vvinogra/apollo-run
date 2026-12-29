---
'apollo-run': patch
---

Android and the adb server: `apollo-run devices` and `run --dry-run` no longer call the devices of a server on another computer ready (a ready, booting or offline one is `needs_action`, and the dry run exits 3 when no test has another device), and an `adb` command that times out says so instead of only `failed (-1)`.
