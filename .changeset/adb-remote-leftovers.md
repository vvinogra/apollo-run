---
'apollo-run': patch
---

Android and the adb server: `doctor` no longer advises `adb kill-server` for a server on another computer, and reports a non-numeric `ANDROID_ADB_SERVER_PORT` as a failed check instead of stopping with no report. A Unix socket (`ADB_SERVER_SOCKET=localfilesystem:...`) counts as this computer, so network capture and camera injection work through it. The MCP `list_devices` no longer calls the devices of a server on another computer ready, and `acquire_device` prefers any other device.
