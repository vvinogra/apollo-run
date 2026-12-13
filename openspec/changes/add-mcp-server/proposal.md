## Why

Coding agents should run, inspect and fix tests directly. finalrun only has skills; artemis has a good MCP tool set and a host-agent mode PR (#114) that never merged.

## What Changes

- MCP server: run_test, run_suite, get_run, stop_run, inspect_trace, diagnose, generate_test
- Host-agent mode: observe and act tools so the IDE agent drives the device with no API key
- Installer for Claude Code, Codex, Cursor and others; skills ported from finalrun

## Out of scope

Remote HTTP transport (later, with auth).

## Capabilities

### New Capabilities

- `mcp-server`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
