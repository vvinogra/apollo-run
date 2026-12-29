---
'apollo-run': patch
---

apollo-run no longer treats the local adb server as remote when `ADB_SERVER_SOCKET` names another computer and `ANDROID_ADB_SERVER_PORT` or `ADB_SERVER_HOST` makes `adb` pass the socket over.
