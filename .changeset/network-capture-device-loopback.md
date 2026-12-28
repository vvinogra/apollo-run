---
'apollo-run': patch
---

Under network capture the app's `localhost` now means what it means without capture: a server on the device answers, and a port `adb reverse` forwards (to the same port or another, e.g. `adb reverse tcp:3000 tcp:8081`) reaches your computer. Both are recorded. A server on your computer that an app reached through `localhost` without `adb reverse`, only because capture was on, is no longer reached; the same goes for a name only the computer resolves to loopback.
