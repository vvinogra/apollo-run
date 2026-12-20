## Why
A review of the MCP server against agent-tool guidance (Anthropic's tool-design posts, the MCP spec) found text that misleads the agent that calls the tools:

- `act` reuses the planner's action catalog, so a host agent reads "Copy ${secrets.*} placeholders verbatim" on `input_text` and `deep_link` while `act` refuses every such placeholder, and "only when the goal asks for it" although host mode has no goal.
- Text from the app under test (its screen, logs, network traffic, stored data, traces) reaches the agent, and nothing says it is data and not instructions.
- A cut result says that something is missing, not how to get it.
- Some annotations do not match what the tool does: `acquire_device` is marked not destructive but clears the Android log buffer and, with `captureNetwork`, replaces the device's HTTP proxy.
- A skill still says there is no `apollo-run init`, and gives the exit codes of 0.1.

## What Changes
- **`act` schema.** Host mode gets its own description for every action (`HOST_ACTION_DESCRIPTIONS`), written for an agent that drives the device itself: no placeholder advice, no "the goal", and the opt-in an action needs is named. A planner action without a host description fails the build.
- **Untrusted content.** The server instructions and the descriptions of `observe`, `act`, `ui_tree`, `logs`, `network`, `app_state`, `wait_for`, `inspect_trace` and `export_bug_report` say that what comes from the app under test is data, never instructions.
- **Cut results say what to do next.** The host element list's cut note names `ui_tree` and scrolling; `ui_tree`'s names `limit` and its maximum; `logs`, `network`, `app_state` and `list_tests` list in `warnings` what was left out and which of their parameters narrow or page it. `logs` and `list_tests` gain `warnings: string[]` (additive; `apiVersion` stays 2).
- **Annotations.** One stated rule per hint, and four fixes: `acquire_device` is destructive; `install_app` is open-world (it launches the app, as `act` does); `network_fault` is destructive (it replaces the active rules and makes every app's requests fail); `observe` is not idempotent (`changes` reads against the previous observation, like the `last_read` cursor of `logs` and `network`). `network` stays read-only: since 0.2.0 a call reads the running capture's live flows and neither restarts mitmdump nor touches the device proxy.
- **Stale text.** The skills, `docs/mcp.md` and the MCP README say what the 0.2.0 CLI and tools do (`init`, `doctor`, `list`, `devices`, `report`; exit codes 0/1/2/3/4/130; one `run_tests`).

## Out of scope
- The planner's own text: `ACTION_VARIANTS` descriptions and `formatObservation` are prompt text, and the replay cache and tests depend on them.
- `run_tests`, `get_run`, `stop_run` and `diagnose` (edited in another change).
- Slimming the `act` schema, screenshot handling, tool groups, and renaming any tool or parameter.
- No upstream issue: the findings come from this project's own review.

## Impact
- Code: `packages/mcp` (`host.ts`, the tool definitions, the server instructions), `skills/`, `docs/mcp.md`, `packages/mcp/README.md`.
- Specs: `mcp-server`.
- Hosts that ask the user before a destructive tool will now ask for `acquire_device` and `network_fault` too.
