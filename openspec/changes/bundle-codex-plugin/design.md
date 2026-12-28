## Context

Codex CLI 0.180.0, checked: a stdio server from a plugin's `.mcp.json` starts in the project folder
when the entry has no `cwd`, but then nothing in the entry can point at a file of the plugin
(`${PLUGIN_ROOT}` is not expanded there). With `cwd: "."` relative paths work and the server starts
in the plugin's folder. In the root `plugin.json` + `mcp.json` layout `${PLUGIN_ROOT}` is expanded,
and the server starts in the plugin's folder as well.

## Decisions

- **A tool, behind a flag.** The agent always knows its project; the protocol does not say it in a
  way every client supports. The tool exists only with `--choose-workspace`, so other installs keep
  a fixed project and load no extra tool.
- **Refuse until it is set.** Searching from the plugin's folder would find nothing, or suggest
  starting a workspace there. The tools that need the project say to call `set_workspace`.
- **No change under a run or a host session**, which read and write in the project they started in.
- **`.codex-plugin/plugin.json` and `.mcp.json`**, as OpenAI support asked for, and as in this
  repository: the ZIP's manifest is the repository's.
- **Bundle from the npm package.** The ZIP holds what npm users run, with the same dependency
  versions, so there is one server to test.
