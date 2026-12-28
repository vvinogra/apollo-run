---
'apollo-run': patch
---

On Android, `launch_app` `args` now reach the app as String intent extras. They were all dropped and the launch still succeeded. An argument the driver cannot put in the intent now fails the launch. This changes the driver only: no CLI command, YAML step or MCP tool sends `args` yet.
