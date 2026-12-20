## 1. Progress on stderr
- [x] 1.1 `runSuite`: a lifecycle hook (`progress`: run started, attempt started, test finished) with position, total, device, attempt and the final verdict
- [x] 1.2 `packages/runner/src/progress.ts`: the lines, one line each, sanitized and cut; colour only when asked
- [x] 1.3 `runFromOptions`: `deps.progress`, every line scrubbed; `quiet` drops the informational lines; the MCP server passes neither
- [x] 1.4 CLI: `--quiet` / `-q`, TTY and `NO_COLOR` detection, the transient status line
- [x] 1.5 Tests: the lines of a pass, a retry, a failure, a not-started test, shards; plain when piped; `NO_COLOR`; quiet; the MCP run log

## 2. summary.json during the run
- [x] 2.1 The model: `state`, `totals.notFinished`, type `not-finished`; the schema file regenerated; `docs/summary-json.md`
- [x] 2.2 `runSuite`: write at the first device request and after every test, atomically, spaced, never before configuration is over; the final write last
- [x] 2.3 The previous `junit.xml` and `summary.md` are removed at the start, written at the end
- [x] 2.4 Tests: every intermediate file validates; a killed run's file; a configuration error still writes nothing

## 3. --last-failed
- [x] 3.1 `packages/runner/src/last-failed.ts`: read the previous summary, the tests that did not pass, errors that say what to do
- [x] 3.2 CLI: the flag, the usage error, "every test passed"; `runFromOptions` keeps only those tests and warns about the ones that are gone
- [x] 3.3 Help: the flag and an example
- [x] 3.4 Tests: failed and error, flaky with `--strict`, a killed run, narrowing, no or invalid summary, everything passed, a test that is gone

## 4. --debug
- [x] 4.1 `packages/runner/src/debug.ts`: the lines for a test's events; `runFromOptions` and `runSuite` log what they load, lease, call and write, through the scrubber
- [x] 4.2 CLI: `--debug` on every command and before it, `APOLLO_DEBUG`, the `debug: +<time>` prefix; unexpected errors print the stack trace only with it
- [x] 4.3 `doctor`, `devices`, `list`, `init`, `mcp serve`: what they loaded and the tools they started
- [x] 4.4 Help pages, the Environment section and the docs table
- [x] 4.5 Tests: the lines of a run; a secret in the env never appears; debug wins over quiet; each command accepts the flag

## 5. Docs
- [x] 5.1 `docs/how-it-works.md`, `docs/summary-json.md`, `docs/testing.md`, `examples/ci/README.md`
- [x] 5.2 The READMEs of `packages/cli`, `packages/runner` and `packages/report-web`

## 6. Readers of summary.json
- [x] 6.1 The live summary is the caller's choice (`liveSummary`): `apollo-run run` asks, the MCP server does not, so `inspect_trace` and `get_run` see what they saw
- [x] 6.2 Report viewer: a summary that says `state: running` is treated as one that is not there yet (run list, progress tracker, the page's loader)
- [x] 6.3 Tests: a caller that does not ask gets the reports once; the viewer lists and follows such a run as in progress, and as unfinished when it was killed
