---
'apollo-run': patch
---

An adb server on another computer named by `ANDROID_ADB_SERVER_ADDRESS` is now treated as remote, so network capture no longer sends the app's `localhost` requests to a port it chose. The MCP `wait_for_condition` tool no longer takes an element for gone when the screen was read only in part, and `install_app` sends progress notifications to a client that asks for them.
