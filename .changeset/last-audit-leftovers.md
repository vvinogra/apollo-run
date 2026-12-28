---
'apollo-run': patch
---

- With `--platform`, `list` and `run` (also `--dry-run`) warn about each step that platform refuses, such as `device: { network: offline }` on iOS in a test that can run on both platforms.
- On an Android device attached with `adb connect` or wireless debugging, the agent and MCP host sessions are no longer offered `set_network`, which could only fail there. A `device: { network: online }` step still runs.
- `apollo-run run --help` no longer shows the two lists of `--allow` names as one repeated line.
