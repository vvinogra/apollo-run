---
'apollo-run': minor
---

`launch_app` now always starts a new process. On Android a running app kept its process, and on iOS an app already in front was left as it was, so a test that restarts the app could pass on a value that was never saved. Existing tests that launch an app already running lose what it held only in memory.
