---
'apollo-run': patch
---

The MCP `acquire_device` tool waits at most 180 s for a device another process has locked, and counts what its driver may take to start from when it holds the device. It sends progress notifications to a client that asks for them. With adb's server on another computer, `run --capture-network` and a host session with capture warn that the app's own `localhost` leads to the computer running apollo-run.
