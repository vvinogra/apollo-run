---
'apollo-run': patch
---

- A Ctrl-C, SIGTERM or SIGHUP that came while `adb` or `simctl` was busy could kill the command that was putting a device setting back, so it stayed changed. So could the second SIGHUP of a closing terminal. In `@apollo-run/security`, `run` now kills nothing on a signal the application handles itself; it aborts its `AbortSignal` to stop commands, and what still runs when it exits is killed then.
