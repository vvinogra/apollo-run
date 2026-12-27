---
'apollo-run': minor
---

Tests may leave the app under test by default, so the agent can tap Allow on a permission dialog, open Settings or go to the home screen without `--allow leave-app`. Set `stay_in_app: true` in a test file to keep that test inside its app. The MCP server's `act_on_device` still needs the `leave-app` opt-in.

When a cached step stops part-way, the agent that finishes it is told what was already done, so it no longer repeats a tap.
