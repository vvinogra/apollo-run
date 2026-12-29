---
'apollo-run': patch
---

The MCP server no longer leaves a runner, port forward, screen recorder or log stream running when it exits before its cleanup has ended them, as on a second signal.
