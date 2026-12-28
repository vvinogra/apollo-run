---
'apollo-run': patch
---

The MCP `acquire_device` tool no longer gives up on an iOS simulator whose runner is slow to launch: its limit is 480 s there instead of 180 s. What `APOLLO_READINESS_TIMEOUT_MS` raises the readiness budget above 60 s is now added to the limit on every platform.
