## 1. Errors
- [x] 1.1 Unknown command: one line, the closest command, where the commands are (exit 2)
- [x] 1.2 `parseFlags` for every command: unknown flag (with the closest one), missing value, unexpected value, unexpected argument; never `parseArgs`'s text
- [x] 1.3 One prefix: `apollo-run` in the unknown-command, Ctrl-C and unexpected-error messages
- [x] 1.4 No workspace: the message says to run `apollo-run init`
- [x] 1.5 Tests: args.test.ts (edit distance, suggestions, each parse problem), help.test.ts (every command's flag errors, prefix scan), the updated Ctrl-C, mcp and workspace tests

## 2. Help
- [x] 2.1 Short `apollo-run --help`; the same on stderr with exit 2 for no arguments
- [x] 2.2 A page per command and `mcp` subcommand with Examples; `run --help` with Environment and exit codes
- [x] 2.3 `apollo-run help <command>`, `help mcp <subcommand>`, and `-h` / `--help` anywhere after a command
- [x] 2.4 Help topics for the prose that left the global help: cache, install, allow, reset, video, signals, exit-codes, environment
- [x] 2.5 `-V`
- [x] 2.6 Tests: every page through `--help`, `-h` and `help`; the examples parse; the Environment section against docs/how-it-works.md; the copied lists (`--allow` names, MCP clients, limits) against their source

## 3. Startup
- [x] 3.1 `main.ts` imports only node modules, help and the parser; `run` moves to run-command.ts; the device pool default to pool.ts
- [x] 3.2 `doctor`, `list`, `devices`, `init` and `mcp` load the runner, the test compiler, the drivers and the MCP server after their flags are checked; `run` checks its flags' shape before loading the runner
- [x] 3.3 Tests: the entry's static imports are node's only; `--version`, `--help` and usage errors work from a copy with no other package installed
- [x] 3.4 Measure `--version` before and after

## 4. Docs
- [x] 4.1 README, docs/how-it-works.md (exit codes, help topics, Ctrl-C, the environment table), packages/cli/README.md, NPM_README.md
- [x] 4.2 Test: the docs' environment table and the help's Environment section name the same variables
