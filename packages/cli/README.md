# @appolo/cli

The `appolo` command line.

See `openspec/specs/` for the requirements this package implements.

## `appolo run [paths...]`

Runs the selected tests (all tests when no paths are given) and writes `junit.xml`, `summary.md`,
`summary.json` and per-test `tests/<id>/events.jsonl` (plus screenshots) to `--artifacts`
(default `./artifacts`). Run `appolo --help` for the flags. Exit codes: 0 passed, 1 a test failed,
2 config or infrastructure error (also a cancelled run), 130 on a second Ctrl-C.

Models config (one source, never merged; see SECURITY.md, "LLM credentials"):

1. `--models <file>`: trusted, unless the file (its path or its realpath) is inside the workspace.
2. `$XDG_CONFIG_HOME/appolo/config.yaml` (default `~/.config/appolo/config.yaml`): trusted, unless
   it is inside the workspace. Skipped when neither XDG_CONFIG_HOME nor HOME is an absolute path.
3. The `models:` section of the workspace `appolo.config.yaml`: untrusted.

A config file without a `models:` section is the models config itself, minus its `mcp:` section
(the MCP server's run limits, see packages/mcp/README.md).

Screenshots cannot be scrubbed. Once a test's events reference a secret (a step whose text uses
`${secrets.x}`, a typed secret, or a masked secret value), its later screenshots are not written:
the event records `{ omitted: 'secret' }`. A secret the app shows on its own, without the test
referencing it, is not detected, so treat kept screenshots as sensitive.

## Installing the `appolo` command

The build (`npm run build`) marks `dist/bin.js` executable. npm links the `appolo` bin at install
time, before the first build: after a fresh `npm ci && npm run build`, run it as `npm exec appolo`
or run `npm ci` again to relink it.
