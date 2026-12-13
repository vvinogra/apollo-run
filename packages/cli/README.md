# @appolo/cli

The `appolo` command line.

See `openspec/specs/` for the requirements this package implements.

## `appolo run [paths...]`

Runs the selected tests (all tests when no paths are given) and writes `junit.xml`, `summary.md`,
`summary.json` and per-test `tests/<id>/events.jsonl` (plus screenshots) to `--artifacts`
(default `./artifacts`). Run `appolo --help` for the flags. Exit codes: 0 passed, 1 a test failed,
2 config or infrastructure error (also a cancelled run), 130 on a second Ctrl-C.

Models config (one source, never merged; see SECURITY.md, "LLM credentials"):

1. `--models <file>`: trusted, unless the file is inside the workspace.
2. `$XDG_CONFIG_HOME/appolo/config.yaml` (default `~/.config/appolo/config.yaml`): trusted.
3. The `models:` section of the workspace `appolo.config.yaml`: untrusted.
