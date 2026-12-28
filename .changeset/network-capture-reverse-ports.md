---
'apollo-run': patch
---

Network capture now follows `adb reverse` to another port: after `adb reverse tcp:3000 tcp:8081`, the app's request to `localhost:3000` reaches port 8081 on your computer instead of answering 502.
