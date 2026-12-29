---
'apollo-run': patch
---

apollo-run no longer treats a local adb server as remote when `ADB_SERVER_SOCKET` names another computer and `ANDROID_ADB_SERVER_PORT` or `ADB_SERVER_HOST` makes `adb` pass the socket over, or when the socket is `tcp:0.0.0.0:<port>`. Android screen recording now asks the same adb server as the rest of the run.
