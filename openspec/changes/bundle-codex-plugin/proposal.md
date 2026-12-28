## Why

OpenAI's plugin directory takes a plugin with a local MCP server only when the server and its
dependencies are in the package. Our plugin starts the server with `npx`, which downloads it. A
server that sits in a plugin is started by Codex in the plugin's folder, so it cannot find the
user's project by itself.

## What Changes

- `apollo-run mcp serve --choose-workspace`: the agent names the project with a new tool,
  `set_workspace`, which only such a server has.
- `scripts/pack-plugin.mjs` builds the plugin ZIP with the server and its dependencies inside; each
  GitHub release carries it.

Out of scope: shipping Node itself; the plugin installed from this repository, which keeps `npx`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `mcp-server`: choosing the project after the server started, and the plugin ZIP.

## Impact

`packages/mcp`, `packages/cli`, `scripts/`, the release workflow, docs and the `apollo-use-cli` skill.
A server started without the flag has the same tools and behaviour as before.
