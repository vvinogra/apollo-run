---
'apollo-run': minor
---

Tests may leave the app under test by default, so the agent can tap Allow on a permission dialog, open Settings or go to the home screen without `--allow leave-app`. Set `stay_in_app: true` in a test file to keep that test inside its app. The MCP server's `act_on_device` still needs the `leave-app` opt-in.

A step is told which checks follow it, so it answers a permission dialog it opened before an `assert:` looks at the app, even when the step does not mention the dialog. A next step that answers the dialog itself still can.

When a step opens a permission dialog and the test goes on with a check instead of another step (an `assert:`, for example), the agent answers the dialog first, even when the step does not mention it. If the check is about the dialog itself, it stays open.

When a cached step stops part-way, the agent that finishes it is told what was already done, so it no longer repeats a tap.
