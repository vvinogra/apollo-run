No bead ids: this checkout has no beads database.

## 1. Tool names
- [x] 1.1 Rename the twelve tools in their definitions (name and title), `BUILTIN_TOOLS` and the exports
- [x] 1.2 Every text that points at a tool uses the new name: descriptions, argument descriptions, errors, hints, `next` texts, the server instructions, the installer's notes
- [x] 1.3 `apiVersion` 4
- [x] 1.4 The skills, `README.md`, `docs/`, the package READMEs, the `mcp-server` spec and the benchmark's allowlist
- [x] 1.5 Tests: the renamed calls; a name test over the tool texts, the instructions, the server's source strings, the skills and the docs; a retired name is an unknown tool

## 2. Tool groups
- [x] 2.1 `tools/groups.ts`: the groups, their tools, the always-on tools, `parseToolGroups` (unknown group, empty list, debug without device)
- [x] 2.2 `createServer`, `runStdio` and the server process take the enabled groups and register only their tools
- [x] 2.3 The server instructions per selection; descriptions and `next` texts drop a pointer at a tool that is not exposed; `get_server_info.groups`
- [x] 2.4 Tests: `tools/list` and the instructions of every valid selection; a tool of a disabled group is unknown; no text names a tool that is not exposed; `--tools tests` over stdio

## 3. CLI
- [x] 3.1 `mcp serve --tools` and `mcp install --tools` (repeatable, comma-separated), usage errors in the CLI's style
- [x] 3.2 The installer's entry carries `--tools`; install again updates it; uninstall removes it
- [x] 3.3 The `mcp serve` and `mcp install` help pages
- [x] 3.4 Tests: the flag's parsing and errors, the entry for every client, the help pages, `apollo-run mcp serve --tools tests` over stdio

## 4. Sizes and docs
- [x] 4.1 Measure every selection (name + description + input schema, and the whole `tools/list` result)
- [x] 4.2 The byte budget test covers the always-on tools, each group and every selection
- [x] 4.3 `docs/mcp.md` "Fewer tools" with the table; one sentence in the README's setup section
