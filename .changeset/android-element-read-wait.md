---
"apollo-run": patch
---

On a screen that is never idle (an animation that does not end), a plain Android observation and the driver's
readiness check no longer wait 10 s before they read the elements: 2 s at most. Two settle waits at once
no longer change each other's wait. Rebuild a driver you build yourself.
