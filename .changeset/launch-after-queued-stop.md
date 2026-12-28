---
'apollo-run': patch
---

Android: `launch_app` with `clearState` no longer loses the screen it has just started on a busy device, such as right after an install, and then reports "not in front after 10s". `pm clear` can return before Android has run the force-stop it queued, so the driver now waits for that force-stop, read from the device log, before it launches. It waits at most 5 s, and not at all when the log cannot be read or does not show the clear.
