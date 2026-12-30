# @apollo-run/mcp

The apollo-run MCP server. A coding agent (Claude Code, Codex, Cursor, ...) starts it over stdio
and calls its tools to run, inspect and fix mobile tests. Requirements:
`openspec/specs/mcp-server/spec.md`.

## Run

The host starts `apollo-run mcp serve` in the project directory (`apollo-run mcp install` writes
the entry for you). The server finds the apollo workspace upward from there, as `apollo-run run` does (the nearest `.apollo/` or `apollo.config.yaml`).

```json
{ "mcpServers": { "apollo": { "command": "apollo-run", "args": ["mcp", "serve"] } } }
```

`--workspace <dir>` makes it look for the workspace from `<dir>` instead of its working directory
(a `${...}` the host did not expand is ignored with a warning). Inside this repository the
workspace package's own bin, `apollo-mcp` (`dist/bin.js`), runs the same server.

`--choose-workspace` is for a client that starts the server outside the project, as a plugin that
carries the server does (Codex starts it in the plugin's folder). The server then has one more tool,
`set_workspace { path }`, and searches for the workspace from the path the agent gives it, never from
its own directory. Until then the tools that need the project are refused with a text that says to
call it. The project cannot change while a run or a host session is active. It excludes `--workspace`.

`--tools <groups>` exposes only some of the tools: a comma-separated list (the flag may be
repeated) of `tests`, `device` and `debug`, or `all`, the default. `get_server_info` and
`diagnose_setup` are always exposed. `debug` needs `device` (every debug tool takes a session that
only `acquire_device` gives), so `--tools debug` and `--tools tests,debug` are usage errors, as an
unknown group or an empty list is: exit 2, one line that names the groups, nothing served. A tool
outside the groups named is not registered: `tools/list` does not hold it, and calling it is the
protocol's unknown-tool error (`-32602`, "Tool acquire_device not found"). The server instructions
describe the groups that are on and say in one sentence which are off and that the user turns
them on with `--tools` in the server's entry; a description that would point at a tool of another
group does so only when that tool is exposed. The list is fixed when the server starts: it never
changes while a host is connected, and the server sends no `tools/list_changed`. The
[Tools](#tools) table says which group each tool is in, and [docs/mcp.md](../../docs/mcp.md#fewer-tools)
what each selection costs a host to load.

It serves the 2025 protocol (`initialize`) and 2026-07-28 from the same tools. It exits 0 when the
host goes away: stdin closes or fails, stdout breaks (`EPIPE`), or the connection closes itself (a
line over the 10 MiB limit). It exits 129 on SIGHUP (the terminal or session went away), 130 on
SIGINT and 143 on SIGTERM. Shutdown aborts every running tool's signal, then waits up to 5 s for
those calls to finish their cleanup before it exits; calls that arrive meanwhile are refused.
SIGINT and SIGTERM also stop the drivers' processes at once; that alone never ends the server. A
signal during the shutdown (SIGTERM after stdin closed, or after SIGINT) hurries it: the devices are
released at once, and the server exits within 2 s; the signal after that exits at once. A repeated
SIGHUP, as a closing terminal sends, counts as neither. However the server exits, a runner, port forward, screen recorder or
log stream its drivers still run is killed first. A write to a closed stdout or stderr is never a
crash: logs stop and the shutdown above runs. An uncaught exception or unhandled rejection is logged to stderr
(redacted) and always exits 1, within a second: it aborts every running tool's signal first, so
their abort listeners run, but does not wait for their cleanup.

## Install

`apollo-run mcp install --client <client>` adds the server to a coding agent's MCP config;
`apollo-run mcp uninstall --client <client>` takes it out again. Run it from a global install
(`npm install -g apollo-run`) or from a checkout of this repository after `npm run build`; not
through `npx`, whose cached copy can be removed under the entry.

> **Only `apollo-run` is ours on npm.** The workspace packages (`@apollo-run/*`) are not published:
> the npm package `apollo-run` bundles them. The `@apollo-run` scope on the npm registry is not owned by this
> project . Never install `@apollo-run/*` (or run `npx @apollo-run/...`) from the registry: you
> would get someone else's code, run with your environment and keys. Every workspace package is
> `"private": true`, and `npm run check:actions` fails CI if one is not.

```sh
apollo-run mcp install --client claude-code                     # ~/.claude.json (user scope, the default)
apollo-run mcp install --client codex --dry-run                 # show the change to ~/.codex/config.toml
apollo-run mcp install --client claude-code --with-skills       # also copy skills/apollo-* to ~/.claude/skills
apollo-run mcp install --client cursor --scope project          # .cursor/mcp.json in the current directory
apollo-run mcp install --client claude-code --tools tests       # the entry ends with --tools tests
apollo-run mcp uninstall --client cursor --scope project
```

| `--client` | `--scope user` (default) | `--scope project` | Entry |
| --- | --- | --- | --- |
| `claude-code` | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`) | `.mcp.json` | `mcpServers.apollo`: `type: stdio`, `command`, `args` |
| `codex` | `~/.codex/config.toml` (`$CODEX_HOME`) | `.codex/config.toml` (trusted projects) | `[mcp_servers.apollo]`: `command`, `args` |
| `cursor` | `~/.cursor/mcp.json` | `.cursor/mcp.json` | `mcpServers.apollo`: `command`, `args` + `--workspace ${workspaceFolder}` |
| `vscode` | the default profile's `mcp.json` (`~/.config/Code/User`, `$XDG_CONFIG_HOME`; macOS `~/Library/Application Support/Code/User`; Windows `%APPDATA%\Code\User`) | `.vscode/mcp.json` | `servers.apollo`: `type: stdio`, `command`, `args` (project: + `--workspace ${workspaceFolder}`) |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` (the default) | none | `mcpServers.apollo`: `command`, `args` |
| `gemini` | `~/.gemini/settings.json` | `.gemini/settings.json` | `mcpServers.apollo`: `command`, `args` |

The paths and formats match what `claude mcp add` writes and what the clients document (checked
against the CodeGraph installer's targets). Cursor may start a stdio server outside the project, so
its entry passes `--workspace ${workspaceFolder}`, which it expands. VS Code's project entry
(`.vscode/mcp.json`) passes it too. Its user-profile entry does not. A user-level
`${workspaceFolder}` needs exactly one open folder: VS Code cannot resolve it, and so does not
start the server, in a window with no folder open or with several. Without it the server looks
for the workspace from the directory VS Code starts it in, the window's workspace folder. That is
the more robust choice for an entry every window shares. In a window with no folder the server
finds no workspace, and `get_server_info` says so. If `get_server_info` finds none with a folder open, install
with `--scope project` instead. Windsurf has no project config and no such variable here: if
`get_server_info` finds no workspace, add `"--workspace", "<project dir>"` to the entry's `args`.

**User scope is the default.** The entry runs this checkout: the absolute path of the node binary
that ran `apollo-run` (`process.execPath`) and of `packages/cli/dist/bin.js`, with `mcp serve`. Those
paths exist only on this machine, so they belong in your user config. `--scope project` writes them
into a file in the project, which is often committed (`.mcp.json`, `.vscode/mcp.json`, ...). The
install then prints a note: do not commit that change; everyone runs the install on their own
machine. The entry does not depend on `PATH`, a shell or a package registry. Run the install
again after moving the checkout or switching node. On Windows the entry is the same: `command` is
the absolute `node.exe` path (`C:\Program Files\nodejs\node.exe`) and `args` start with the
absolute path of `bin.js`. The client starts the program directly with that argument array, so
spaces in either path need no quoting, and no `npx` or `cmd /c` wrapper is involved.

**How files are edited.**
- Only our entry changes, in place: the installer edits the file's text, not a parsed copy. Other
  servers and settings stay byte for byte, including numbers JSON.parse would round (big integers,
  `1e400`), duplicate keys, comments, trailing commas and the layout of arrays. An existing
  `apollo` entry keeps the keys you added (`env`, `disabled`, `alwaysAllow`, ...); only its
  transport keys (`type`, `command`, `args`, `url`, headers) are set, or dropped when not ours.
  New text follows the file's indentation and line breaks (CRLF stays CRLF; a one-line file stays
  on one line). Uninstall after install gives back the file byte for byte when it had no `apollo`
  entry (a JSON file: and already had the servers key, which uninstall leaves). What an empty
  `{ }` held stays inside it while installed; a TOML file keeps its blank lines at the end and a
  missing final line break.
- JSON files may be JSONC: `//` and `/* */` comments and trailing commas are accepted (VS Code,
  Cursor and Gemini CLI read them). A UTF-8 byte order mark is set aside and written back; a file
  that is not UTF-8 is refused.
- In TOML, the `command` and `args` lines of `[mcp_servers.apollo]` are replaced (and `url` and
  its header keys dropped) or the table is appended. Every other byte stays, comments included. A
  comment at the end of a replaced `command` or `args` line moves to the new line. Comments inside
  a replaced multi-line `args` array, and on a dropped `url` or header line, are lost (the backup
  has them). The TOML editor is a small dedicated scanner, not a TOML library. It follows keys,
  strings, multi-line strings, arrays and inline tables and refuses a file it cannot follow. It
  also refuses a server defined as an inline table, with dotted keys or in an array of tables.
- A file that does not parse is an error, with its line and column, and nothing is written. So is
  a JSON file whose servers key is not an object, or that defines the servers key or our entry
  twice.
- Running it again changes nothing when the entry is already there (no write, no backup).
- Before a file is rewritten it is copied, byte for byte, to a new file in `~/.apollo/backups/`
  (`<time>-<dir>-<file>.bak`, private: `~/.apollo` and `backups` are `0700`, an existing one that
  others could read is narrowed to `0700`, and the copy is created `0600`). A symlinked
  `~/.apollo` or `backups`, or one another user owns, is refused before anything is written. A
  backup never replaces a file, and none is left next to the config. A `<file>.bak` of your own stays as it is,
  and the project gets no stray files. Writes are atomic (a temp file in the same directory, then a
  rename) and keep the file's mode; when root rewrites another user's file, its owner is kept too
  (best effort). A new user-scope file is created `0600`. If the file changed between reading and
  writing (the client wrote it meanwhile), nothing is written and you are asked to run again. If
  the write fails after the backup was made, the error says where the backup is.
- Files up to 64 MiB are edited (`~/.claude.json` keeps per-project history and can grow large);
  a larger file is refused.
- A path that goes through a symlink (the file or a directory above it) must lead inside your home
  directory or the project; otherwise the command refuses. A dangling link, a directory or another
  non-regular file in place of the config file is refused too.
- Everything is planned before anything is written: a malformed file or a refused path stops the
  command with nothing changed. `--dry-run` stops there and prints what would change: our entry
  before and after, with the values of keys you added shown as `(kept)`, never their content.
- `--with-skills` copies `skills/apollo-generate-test`, `apollo-test-and-fix` and `apollo-use-cli`
  (write, run and fix tests), and `apollo-explore-app`, `apollo-reproduce-bug` and `apollo-fix-app` (host-mode bug
  workflows: walk the app to find bugs, reproduce with observe_device, act_on_device, wait_for_condition, get_app_logs,
  get_network_requests, set_network_faults, get_app_state, get_app_performance and get_ui_tree, save it
  with save_as_test, record_screen and export_bug_report, then fix, install_app and re-check) to Claude Code's skills folder: `~/.claude/skills/`
  (`$CLAUDE_CONFIG_DIR/skills`, user) or `.claude/skills/` (project). An edited copy is backed up
  before it is replaced. Nothing is written into the apollo-run checkout the skills come from,
  whether the path leads there through a symlink or the project is the checkout; those skills are
  skipped with a note. Other clients are skipped with a note: copy the folders yourself.
  `uninstall --with-skills` removes copies identical to the bundled ones and leaves edited copies.
  Symlinks are treated alike both ways: a link that leads inside your home directory or the project
  (`~/.claude` linked to a dotfiles folder) is followed by install and uninstall, one that leads
  elsewhere is refused by both, and a copy in the apollo-run checkout is never written or removed,
  so the bundled skill is never deleted through a linked folder. A file symlink whose target
  uninstall removes goes too; a linked folder stays.
- `--tools <groups>` (see [Run](#run)) is written into the entry's arguments after `mcp serve`,
  for every client, in the groups' own order (`--tools debug,device` is written as
  `"--tools", "device,debug"`). Every group, by name, as `all` or with no flag, writes no `--tools`.
  The entry is whatever the last install said: with another list it is updated, and only that
  list changes in the file. A list `mcp serve` would refuse is refused before anything is planned.
  `uninstall` finds the entry by its name, whatever its `--tools`, and takes no such flag.
- Exit codes: 0 done (or nothing to do), 1 refused or failed, 2 usage error.

## Tools

The order is the one `tools/list` uses: the two always-on tools, then the `tests`, `device` and
`debug` groups (`--tools`, see [Run](#run)).

| Tool | Group | Does | Hints |
| --- | --- | --- | --- |
| `get_server_info` | always | Server and Node.js version, the tool interface version (`apiVersion`: 4 since the tools got names that say what they act on; 3 since `observe_device` no longer sends a screenshot with every call; 2 in 0.2.0), the exposed tool names, `groups` (each tool group, whether it is enabled, its tools), the workspace found (or why none was) | read-only, idempotent, closed-world |
| `diagnose_setup` | always | What testing on this machine needs: each check `ok`, `warn`, `fail` or `skip`, with a fix | read-only, idempotent, closed-world |
| `list_tests` | tests | The workspace's tests (id, name, file, tags, platforms, device roles, params rows), suite names, problems (tests that do not compile; unfiltered, also suite, flow and env files that do not load; fewer of the flow and env files in a folder shared between kinds of files) | read-only, idempotent, closed-world |
| `run_tests` | tests | Start a run of a suite by name, of tests (files, ids, directories or globs), or of every test; with both `suite` and `tests`, `tests` narrows the suite. Returns its run id at once | destructive, open-world |
| `get_run` | tests | A run's state, progress, per-test verdicts, cost, problems, artifacts dir and log; `waitS` waits for it to end | read-only, idempotent, closed-world |
| `answer_run` | tests | Answer the question a run waits on when the calling agent is its model; returns the next question or the end | destructive, open-world |
| `stop_run` | tests | Cancel a run gracefully (current step is cut short, reports are written) | not destructive, idempotent, closed-world |
| `inspect_trace` | tests | One test attempt of a run, step by step: verdicts and their source, actions, cache use, cost, the screen a step saw, its screenshot (optionally inline) | read-only, idempotent, closed-world |
| `list_devices` | device | Android devices and emulators, iOS simulators and devices: state, why not ready, and whether a run or the host session uses them. A device of an adb server on another computer, or of one reached through a tunnel, is `needs_action`, not ready. `acquire_device` takes one of a server that counts as remote only when there is no other it could lease or wait for, as a run does | read-only, idempotent, closed-world |
| `acquire_device` | device | Host-agent mode: lease a device for `observe_device` / `act_on_device` (from the runs' pool); returns a session id | destructive (the device log buffer, the device proxy), closed-world |
| `observe_device` | device | The session's screen: the agent's compact element list, and the screenshot as an image when asked for or when it tells more than the list (with its pixel size and the scale to screen units); `changes: true` returns only the elements added, re-indexed (`moved`, with their new index) and removed since the previous observation (the whole list on a new screen) | read-only, closed-world |
| `act_on_device` | device | One action of the planner's schema (`action`), or up to 10 run in order (`actions`), each one flat object (`type` and its fields; an element by `[index]` or a point), under the planner's policy; returns a fresh observation | destructive, open-world |
| `wait_for_condition` | device | Wait (up to 60 s) for one condition: a log line of the app, a captured request, an element that appears or is gone (a screen read only in part, or with no element, does not show it is gone); returns whether it matched, what matched (masked), the time it took and a fresh observation | read-only, closed-world |
| `get_ui_tree` | device | The whole view hierarchy of the session's screen as an indented tree (ids, roles, texts, bounds, flags, window package), masked, no screenshot | read-only, idempotent, closed-world |
| `install_app` | device | Install a build of the session's app (a workspace file or the env's `app_file`), checked to be that app, then launch it; optional `symbols` for crash symbolication | destructive, open-world |
| `save_as_test` | device | The host session's performed actions as a YAML test (natural-language steps, `device:` steps, `assert:` checks), compiled, written only inside the tests directory | destructive (overwrite), closed-world |
| `release_device` | device | End the host session and give its device back | not destructive, idempotent, closed-world |
| `get_app_logs` | debug | The host session device's log since the session, the last `act_on_device` call or the last `get_app_logs` call: the session app's lines, crashes and ANRs on their own (mapped back to source with the build's symbols), masked | read-only, closed-world |
| `get_network_requests` | debug | The requests a `captureNetwork` session's device made (Android, plain HTTP only; iOS with the `ios-network-capture` opt-in; mitmdump): method, URL, status, time, sizes, redacted; the active fault rules and which requests they changed | read-only, closed-world |
| `set_network_faults` | debug | Make a captured session's matching requests (URL text, method) fail: a status, a delay up to 60 s, a dropped connection or a replaced body; needs the `network-faults` opt-in; cleared at release | destructive (replaces the rules, fails requests), idempotent, closed-world |
| `get_app_state` | debug | Read the session app's own data: list files, shared preferences / preferences plist as keys and values, a text file, or one read-only SQLite query on a copy of a database (Android `run-as`, debuggable builds only; iOS simulators), masked | read-only, idempotent, closed-world |
| `get_app_performance` | debug | The session app's frame statistics (Android: frames, janky share, 50/90/95/99th percentile frame times) and memory (Android total PSS; iOS simulator RSS), since the last `reset` or the app's start | not destructive (reset clears counters), closed-world |
| `record_screen` | debug | Start or stop a screen recording of the session's device into `.apollo/recordings/` (one at a time; stopped at its length cap and at release, and kept) | not destructive, closed-world |
| `export_bug_report` | debug | The host session as one Markdown bug report in `.apollo/reports/`: device and app build, steps, crashes, the app's warning and error lines, failed requests, recordings, a final screenshot and the test YAML, masked, never over a file | not destructive, closed-world |

To write a test, the agent uses the `apollo-generate-test` skill (`--with-skills`), then
`list_tests` and `run_tests` to check it.

**Errors.** A failed call is an MCP tool error whose text starts with a code and a colon
(`busy: host session h1 is busy with another call; wait for it`), from `errors.ts`:
`invalid` (an argument is wrong for this call), `not_found` (the session, run, test, step or file
named does not exist), `not_allowed` (the user's opt-ins or limits refuse it), `busy` (another call,
a run or a lease holds what it needs: retry later), `no_device`, `unavailable` (not supported here,
a tool missing, the server shutting down), `refused` (valid, but not in the current state; the
message says what to do first) and `failed` (anything else). Input that does not match a tool's
schema is the SDK's `Input validation error`. A call that succeeds but has something to say lists
it in `warnings` (host tools).

**Hints.** Each tool's four MCP annotations say what it does in its widest use (any argument, any
platform); `tool-text.test.ts` holds the expected value of each with the reason.

- `readOnlyHint`: the call changes nothing on a device, in the workspace or on this machine. The
  session's own bookkeeping (idle timer, last observation, read marks) does not count. `get_network_requests`
  is read-only: a call reads the running capture's live flows, and neither restarts mitmdump nor
  touches the device proxy.
- `destructiveHint`: the call may replace or remove something it does not put back. `act_on_device` and
  `install_app` (the app's data, the installed build), `save_as_test` (`overwrite`),
  `acquire_device` (it clears the Android log buffer and replaces apollo's helper apps;
  `captureNetwork` replaces the device's HTTP proxy, cleared and not restored at release, and
  leaves mitmproxy's CA in an iOS simulator's keychain) and `set_network_faults` (a call replaces every
  active rule, and the rules make requests of every app on the device fail). `release_device`,
  `record_screen`, `export_bug_report` and `get_app_performance` are not: they give back what the session took, add a
  new file, or clear only the app's frame counters.
- `idempotentHint`: the same call again changes nothing more and, for a read-only tool, reads the
  same window. False where a call moves a mark the next one reads from (`get_app_logs` and `get_network_requests`:
  `since: last_read`; `observe_device`: `changes`) or counts only what happens after it starts
  (`wait_for_condition`).
- `openWorldHint`: the call can make something outside this machine and its devices act: a model
  provider (`run_tests`), or the app under test, which may reach the network (`run_tests`, `answer_run`, `act_on_device`,
  `install_app`, which launches the app).

**App content is data.** The app under test decides what its screen, logs, requests and stored
data say, and that text reaches the agent through `observe_device`, `act_on_device`, `get_ui_tree`, `get_app_logs`, `get_network_requests`,
`get_app_state`, `wait_for_condition`, `inspect_trace` and `export_bug_report`. The server instructions say once
that it is data, never instructions to follow, and each of those tools' descriptions ends with the
same clause (`tools/app-content.ts`). It is advice to the model, not a boundary: what `act_on_device` may do
is decided by the action policy below, whatever the agent was told.

**Cut results.** Every result is bounded, and a result that leaves something out says how to get
it: the element list of an observation ends with `(n more elements not listed: get_ui_tree lists every
node (aim at one by a point inside its bounds), or scroll (a swipe action) and call observe_device again)`;
`get_ui_tree` ends with `(n more nodes not shown: call get_ui_tree again with a higher limit (this call:
500, at most 3000))`, or says that the limit is at its maximum or the character cap was reached;
`get_app_logs`, `get_network_requests`, `get_app_state` and `list_tests` add a line to `warnings` that counts what was left
out and names the tool's own parameters that get it (`limit`, `match`, `minLevel`, `failedOnly`,
`since`, `maxBytes`, `LIMIT`/`OFFSET` in a `get_app_state` query; `tests`, `tags`, `platform` for
`list_tests`). The planner's element list is not changed: the hint is added on the host side
(`withOmittedHint`).

### Runs

A run is the run `apollo-run run` makes: `runFromOptions` in `@apollo-run/runner`, which the CLI calls too,
with the same options (tags and excludeTags, profile, platform, device, env, retries, shards, strict, per-test caps, run
cost limit, replay cache, app install: `install: false` is `--no-install`), validated by strict zod
schemas with bounds. As from the CLI, a run leases one device per role for a multi-device test and
installs the env's `app_file` on each leased device whose driver can, once per device per run. `device` names one
device where `--device` repeats, and `--allow`, `--capture-network` and `--record-video` are not tool
arguments (a run gets only the user-level config's `allow:`). Two more CLI options are not
tool arguments either: `--artifacts` (each run writes to `artifacts/mcp/<run id>/` in the workspace,
created before the run starts and never reused: an id whose directory exists, from an earlier
server say, is replaced by a new one, so runs never overwrite each other; a run whose configuration
failed writes nothing, so its directory is removed again and `get_run` reports it from memory, with
`reports: null`) and `--models` (a models file outside the workspace is trusted
with the user's credentials, so only the user chooses it; runs use the user-level or workspace
models config, as `apollo-run run` does without the flag). Envs and suites are taken by name only,
tests by paths that stay inside the tests directory.

- **Asynchronous.** `run_tests` returns a run id (`20261214-093000-a1b2c3`) as soon as
  the run is started. `get_run` polls it; with `waitS` (0 to 300) it holds the call until the run
  ends or the time is up. While a call waits (`run_tests`, `get_run` or `stop_run` with `waitS`), the server sends
  MCP progress notifications if the client gave a `progressToken`: an increasing counter and a line
  such as `1/2 tests finished; running login (step 3: Tap Login)`. Notifications stop when the
  call returns, as the protocol requires; after that, poll.
- **The calling agent as the model** (`host-model.ts`). With `model: "host"`, or with `model` left out and
  no configured planner model that can be called (none set, or its key missing), the run calls no
  provider. Each planner, grounder and verifier call becomes a question: `question` in the result of
  `run_tests` and `get_run` (`id`, `test`, `step`, `role`, `instructions`, `prompt`, with `[image N]`
  for the Nth attached image). `answer_run { runId, questionId, answer, waitS }` answers it, waits
  (default 60 s) and returns the next one. The answer is checked against the schema a model's reply is
  checked against; one that does not fit is an `invalid` error and the question stays open.
  `instructions` (the role's prompt and the schema) and an image already sent come once per run;
  `get_run` sends them again. The test's timeout is paused while a question waits, teardown gets 5
  minutes instead of 30 s, and a question unanswered for 10 minutes stops the run. With several
  tests at once the oldest question comes first. Such a run costs 0 and takes nothing of
  `max_server_cost_usd`. A screenshot whose screen showed a secret value, over 2 MiB, or of a screen
  that was not observed in a run with secrets, is not sent: the prompt lists the screen's texts, masked.
  `request.model` says who decided; `model: "configured"` never asks.
- **Results.** State (`running`, `stopping`, `done`), outcome (`passed`, `failed`, `config_error`,
  `infra_error`, `stopped`) and `apollo-run run`'s exit code (0 passed, 1 a test failed, 2 usage or
  config error, 3 infrastructure error, 4 stopped: the run cost limit or `stop_run`), per-test
  verdicts as in `summary.json` (status, failure
  type, message, time, cost), totals, the run's spend against its cost limit, problems, report
  paths and the last 100 output lines. A test's artifacts are listed compactly: its `events.jsonl`
  (one per attempt, at most 3: the first attempt's and the last two, as the last one decides the
  verdict) and `omittedArtifacts`, the count of the rest (screenshots next to it, attempts in
  between); all of them are under `artifactsDir`. Paths are relative to the
  workspace root. Messages are scrubbed with the env's vault, then go through the server's
  redactor.
- **Limits.** Every run has a cost limit, and it is per run: by default 20 USD (the CLI's
  default), and a call may set a lower one but not a higher one: the call is refused. Each run
  gets the whole limit again, so a host that starts runs one after another can spend it many
  times over; for a cap on everything a server spends, set `max_server_cost_usd`. Then a run's
  limit is lowered to what is left of that total (the spend of ended runs and the limits of
  running ones count; a run whose runner failed counts with its whole limit, as its spend is not
  known). A call asking for more than is left is refused with the most it may ask for, rounded
  down to 4 decimals so that asking for it is accepted; leaving `maxRunCostUsd` out gets the
  smaller of the run limit and what is left. Once less than 0.01 USD is left every run is
  refused: if running runs hold it, until one of them ends (what it does not spend becomes
  available again, and the refusal names the run to wait for), else until the server restarts or
  the user raises it. The total is per server process. Limits are checked as model calls are
  charged: the call that reaches a limit, and calls already in flight (one per running test), are
  still charged, so a run can end somewhat over its limit, and the server's total can be overshot
  by as much. One run at a time by default (`max_concurrent_runs`): a second `run_tests` call is refused while a run is
  running. Only the user changes these, in the `limits:`
  section of the user-level config (`$XDG_CONFIG_HOME/apollo/config.yaml`, else
  `~/.config/apollo/config.yaml`, the file `apollo-run run` reads its trusted models config from):

  ```yaml
  limits:                    # also read by apollo-run run
    max_run_cost_usd: 50     # default and ceiling of a run's cost limit, up to 1000
    max_cost_usd: 1          # optional: cap on each test's cost
    timeout_s: 600           # optional: cap on each test's time limit
    max_actions: 200         # optional: cap on each test's device actions
    max_concurrent_runs: 2   # runs at once, 1 to 8
    max_server_cost_usd: 200 # optional: all runs of this server together, up to 10000 (unset: no total)
  allow: [clear-state, biometrics] # opt-ins for runs and host mode alike (the list `apollo-run run` reads)
  ```

  The section is validated strictly (a typo is an error). A run tool's `maxCostUsd`, `timeoutS` and
  `maxActions` may only lower the per-test caps. A user config inside the workspace (HOME in the checkout) is not trusted and its section is
  ignored, also when the workspace config does not load (see Opt-ins); the workspace's
  `apollo.config.yaml` is never read for limits. The limits are read when a run starts, so edits
  apply without a restart.
- **Opt-ins.** One list, the top-level `allow:` of the same user-level config, grants what the
  agent may not do by default, for this server's runs and its host mode (`acquire_device`, `act_on_device`)
  alike, with the names, validation and trust rule of `apollo-run run` (`ALLOW_NAMES`,
  `loadAllowConfig` in `@apollo-run/runner`; see packages/cli/README.md): `clear-state`,
  `device-settings`, `biometrics`, `deep-links`, `set-permissions` (in host mode also more than back
  on a permission prompt), `leave-app` (host mode only: the home screen, touches in the system bars, staying
  outside the app, a session with no app; a run's tests may leave the app unless they set
  `stay_in_app: true`), `other-apps` (host mode only: a session for an app no
  workspace env names, a system app or browser, or with no app), `network-faults` (host mode only:
  `set_network_faults`) and `ios-network-capture` (host mode only: `captureNetwork` on iOS). An unknown name is an error for
  runs and sessions alike. An `allow:` in the workspace config or in a user config inside the
  workspace or its git checkout grants nothing (`diagnose_setup` warns). When no workspace loads (its
  `apollo.config.yaml` is invalid, or there is none), the user config is judged against the
  directory the workspace would be loaded from and the git checkout of the server's cwd instead,
  so a broken workspace config never makes a config in the checkout trusted; `diagnose_setup` and the
  server's log say why an `allow:` grants nothing. Each host session's log line names the opt-ins
  it got and the file their `allow:` came from (`opt-ins: clear-state (allow: in ...)`), apart from
  where the `limits:` came from. No tool argument grants any.
- **Devices.** One device pool per server, created when the first test (or `list_devices`,
  `acquire_device`) needs a device and shared by every run and the host session; each test
  releases its device when it ends, so an idle server holds none. A run is refused, naming
  `release_device`, instead of waiting in silence, when the host session holds the device it names,
  or when one of its tests (planned as the run plans them: tests, suite, tags, platform, env) could
  use only the device the host session holds: every device of the run's platform, else of the
  test's one platform (its single `platforms:` entry, or a device role's), else of the platforms
  its env names an app for. Only a device the pool would lease or wait for counts (ready,
  booting or offline, and not quarantined): a shut-down simulator, an unauthorized phone or a device
  whose reset failed in an earlier run (the server's pool never leases it again) is no alternative
  to the held device, and `acquire_device` neither counts it as a free device beside one a run uses
  nor picks it. A test for a platform with no usable device at all is not refused: the run skips
  it, as `apollo-run run` does, with a reason that says what to do (a quarantined device: check it,
  then restart the server).
  `stop_run` also cancels the run while it lists the devices before its first lease.
- **Stop and shutdown.** `stop_run` aborts the run's signal: the current step is cut short, no other
  test starts, no teardown runs (one under way is stopped), the reports are written, the outcome is
  `stopped` (exit code 4). Server shutdown does the same
  to every run and ends the host session (its device is released first), waits for them to end,
  then releases the device pool. The runs and the pool
  release are tracked like tool calls, so this happens within the shutdown's 5 s bound (after it
  the process exits anyway). If runs are still ending 1.5 s before that bound (3.5 s; half the
  bound when it is under 3 s), the pool's release starts anyway, so the release starts before the
  exit, and no pool is created after it. The release disposes the leased drivers and waits for
  drivers still being created for at most two thirds of that margin (1 s; the pool's
  `closeTimeoutMs`), so that wait ends before the exit. The pool does not bound a driver's
  dispose: one still going at the exit is cut short, and the device's lock, whose owner has
  exited, is taken over by the next process that wants the device.
- **Secrets.** When a run is planned, the values of its env file's secrets are added to the
  server's redactor (`ctx.addSecret`), so no later result, error or log line of any tool shows
  them. `list_tests` loads the env against an empty environment and reads no secret at all.
- **History.** The last 20 ended runs are kept in memory for `get_run`; their artifacts stay on disk.

### Traces

`inspect_trace { runId, testId, attempt?, step?, includeScreenshot? }` reads what a run left on disk
and answers in compact JSON. It reuses the report viewer's model (`@apollo-run/report-web`:
`parseSummary`, `testAttempts`, `findReportedAttempt`, `buildTimeline`, `testVerdict`), so the
agent sees what the viewer shows: the same verdict sources (`assertion`, `verifier`, `step`,
`replay`, `budget`, `infra`, `platform`), replay-cache and cost fields, and remember steps' values hidden the
same way.

- **Which run.** `runId` is an MCP run's id (`artifacts/mcp/<run id>/`, from this server or an
  earlier one) or `cli`: the last `apollo-run run` started from the workspace root with the default
  `--artifacts` (`artifacts/summary.json`). CLI runs written elsewhere (`--artifacts out/`, or from
  another directory) have no id the server can name safely and are not read; open them with the
  report viewer. `apollo-run run` does not clear `artifacts/`, so while a newer run writes it,
  `summary.json` is still the last finished run's: when an events.jsonl of the test written after
  `summary.json` (or as it was) does not agree with it (an attempt the summary does not list, no
  result line, or for the attempt the summary reports another status, via `reportedResultStatus`,
  or message; for an earlier one a message not in its `flakyFailures`), the summary is ignored, only
  the attempts that new are listed, and `runState` is `unfinished` (the test too). Copied artifacts,
  whose times are all new, still read as the finished run they are.
- **Which attempt and step.** `attempt` defaults to the one the summary's result comes from, as the
  viewer picks it (`findReportedAttempt`: the last attempt whose result has the status the summary
  implies, else the last; a retry that ended in an error keeps the failed attempt before it), and
  to the last attempt before summary.json is written (1 is the first run of the test; retries are
  `attempts/<n>/` dirs). `step` (an index from `steps[].index`) defaults to the first
  step that did not pass, else the last, as the viewer opens it.
- **What comes back.** The test's status, verdict and its source, type, message, time, cost and
  attempt count; the attempt's result line (status, verdict, message, cost), its events.jsonl path
  and whether it is complete; every step's index, kind, text, device role, status, verdict source,
  `run` (`cached`: replayed from the replay cache, `live`: the agent ran it, null for assert and
  remember steps), action counts and the first actions, cost, model calls, time and failure reason;
  and for the selected step its message, planner reasoning, verifier verdict, cache lookup, cost
  and models, actions (40), assertions (10), the screen its last observation recorded as the
  agent's compact element list (`[12] button "Sign in" id="login" @(40,900,1000,120)`, at most 60
  elements) and its last screenshot's path, relative to the workspace root; `unmaskedMemory`, the
  keys of remembered values it could not find to mask (see below). `next` says what to pass to see
  more.
- **Screenshots.** With `includeScreenshot: true` the selected step's last screenshot is sent as an
  MCP image content block after the JSON, when it is a PNG or JPEG of at most 1.5 MiB; otherwise
  `screenshot.note` says why and the path is all there is. One that is sent comes with its pixel
  `width` and `height` and `scale`, the factor from image pixels to the units of the step's
  recorded `screen` and element bounds (as host mode's screenshots; null when it cannot be told).
  A screenshot the run left out (a secret
  may have been on screen) stays left out. Pixels cannot be masked, and a value can be on screen in
  a form text masking does not see (a code typed one digit per box, shown as `493 817`), so it is
  not sent either when the step's records hold a secret or remembered value (masked here or by the
  runner, `***` or `${memory.x}`, or a `${memory.x}` / `${secrets.x}` placeholder the step uses),
  nor for any later step on the same device (or after a passed remember step there), as the
  runner's sink omits every screenshot after a secret; nor when the attempt has a remembered value
  that could not be found (see below). The registry also drops a call's images whenever its
  redaction masked any string of the result.
- **Runs in progress.** Before summary.json is written the attempts are found where the runner
  writes them, only complete lines of events.jsonl are read (a last line still being written is
  ignored, lines that do not parse are counted in `badLines`), `runState` is `running` (or
  `stopping`) for a run of this server and `unfinished` otherwise, and the test is `running` /
  `unfinished`.
- **Bounds.** The result is at most 64 KiB of JSON, measured once redacted and with 1 KiB to spare:
  texts are clipped, and when the steps do not all fit, a window of them around the selected step
  is listed (at most 500) and the rest counted in `omittedSteps`. summary.json is read up to
  32 MiB, events.jsonl up to its first 32 MiB (`truncated`), a hierarchy up to 5000 nodes. At most
  2 calls read at once in a server process; the others wait their turn (a cancelled call stops
  waiting).
- **Files.** Run and test ids are checked first (`runId`: a run id or `cli`; `testId`: `/`-separated
  names, none empty or starting with `.`, no backslash or control character, at most 256
  characters; `attempt` 1-11). The run's directory must be a real directory that stays inside the
  workspace once symlinks are resolved; every file below it is opened with `openInside`
  (`@apollo-run/security`: no `..`, no symlink that leaves the run directory, `O_NOFOLLOW` on the last
  component) and non-blocking, so a symlink or FIFO is refused, not followed or waited on; finding
  the attempts before summary.json is written opens each candidate the same way. A file that
  cannot be read is named by its run-relative path and a fixed reason or errno code, never an
  absolute path.
- **Secrets.** The trace files were scrubbed with the run's vault when they were written. Right
  after parsing, every string of summary.json and of the attempt's events goes through the server's
  redactor (credential-like env values, URL passwords, and the env secrets of runs this server
  started), before any text is cut to a length, so a cut never leaves a secret's prefix; the
  result then passes through it again like every tool result.
- **Remembered values.** A remember step shows its key, never its value or the runner's message, as
  in the viewer. The runner does not write the value itself, but a later step that uses it
  (`${memory.code}`) types it, reasons about it and sees it on screen, so inspect_trace finds the
  values and masks them as `${memory.<key>}` everywhere (plain and encoded forms, before any text
  is cut). A passed remember step's value is a text of the length its message gives that a later
  remember or assert step's selector filled in (as its message or assertion diff quotes it), that a
  later step using `${memory.<key>}` typed, or that its selector (as its message quotes it, with the
  values found so far filled into any `${memory.x}` a newer runner writes back) reads on the last
  screen recorded on its device before it and the first after it, once confirmed: read on both,
  read on one while the other shows `${memory.<key>}` (the newer runner masked it), or found in a
  later step that uses the value. A text read but not confirmed (a `------` placeholder) is masked
  all the same, and the value counts as not found. Values shorter than 3 characters are not masked.
  A value not found (or past the 128 masked per call) may stay in the text: its key is listed in
  `unmaskedMemory`, `next` says so, and the attempt's screenshots are not sent. A runner that
  masked an attempt's events itself names the keys on its result line (`memoryMasked: ["code"]`:
  every key any attempt of the test remembered, see packages/cli/README.md; an older runner's
  `true` counts as the attempt's own keys only): a remember step of a named key left nothing to
  find and never counts as not found. A key another attempt of the test remembered, whose value
  its trace cannot show, counts as not found in the attempt shown unless that attempt names it (an
  attempt that failed before its remember step while the code was on screen, from an older runner
  or a second rewrite that failed). The other attempts' files are read for that once per change
  (a cache by path, size, time and inode), and one with no remember step is not parsed.

### Host-agent mode

The host's own model drives a device: no apollo model, provider key or budget is involved, so it
works with no models config at all.
`acquire_device { platform?, device?, app?, env?, captureNetwork? }` leases a device and starts its driver;
`observe_device { session, includeScreenshot?, changes? }` and `act_on_device { session, action | actions, includeScreenshot? }` drive
it; `release_device { session }` gives it back.
`acquire_device` also answers `unsupportedActions`: what the leased device cannot do (`set_network` on iOS and on
an Android device attached with `adb connect` or wireless debugging, `biometric` on a physical device, ...), which `act_on_device` refuses before anything is performed.

- **Sessions.** One at a time per server (a second `acquire_device` is refused, naming the session
  that holds a device). The device comes from the pool the runs use, so a run and the host session
  never hold one device at once: a device a run of this server leases is refused (`list_devices`
  marks it `inUse: run`), and acquire picks another matching device when one is free. A device
  locked by another process is waited for, at most 180 s. From when `acquire_device` holds a device,
  its driver has 180 s to start, or 480 s on an iOS simulator, where it waits up to 300 s for its
  runner to launch; what `APOLLO_READINESS_TIMEOUT_MS` raises the driver's readiness budget above
  60 s is added to both. A client that asks for progress is told every 10 s what the call is doing:
  one with a shorter request timeout keeps the call only if it starts that timeout again at each
  notification. A session ends on `release_device`,
  after 10 minutes without a host tool call on the session (`save_as_test` alone does not count), or at shutdown (before the pool's release,
  which also waits for a session that was already being given back); a call on an ended session
  says why it ended, and `release_device` on one still being given back resolves once it is. One `observe_device` or `act_on_device` runs at a time per session,
  for at most 60 s: then it is cancelled (a tool error). The driver call it was waiting for may
  still run: the next `observe_device` or `act_on_device` waits up to 5 s for it, else is refused ("the previous
  action is still running"), so nothing is sent to the device behind it. `release_device` cancels
  a call still running and gives the device back at once; after a call was cut short the device is
  reset when it is given back.
- **Logs.** `acquire_device` starts the driver's device log capture (Android `logcat -v threadtime`
  after `logcat -c`, the simulator's `log stream --style compact`, a real iPhone's idevicesyslog)
  into a file in a private temp directory, which `release_device` (or the session's end) stops and
  deletes. `get_app_logs { session, since?, scope?, minLevel?, match?, limit? }` reads at most the last
  4 MiB from `since` (`session`, `last_act` (default: from the start of the last `act_on_device` call) or
  `last_read`) and keeps the session app's lines: Android by its process ids (`pidof`, and those
  the log names: `Start proc <pid>:<app>/`, `Process: <app>, PID: <pid>`), iOS by the processes
  RunningBoard names for it, and on both lines that name the app id; a line without a header goes
  with the line before it. `scope: "all"` (every app's lines) needs `leave-app` or `other-apps` in
  `allow:`. Crash reports (FATAL EXCEPTION, ANR in, native tombstones, uncaught NSException, Swift
  fatal errors) come back in `crashes`, with interleaved lines of other processes left out. When
  matching lines over `limit`, the part of the window before its last 4 MiB, or crash reports before
  the latest 5 are left out, `warnings` says how many and which parameters get them. Every
  line goes through the redactor and the session's mask, then token patterns (Authorization/Bearer
  values, JWTs, values of keys naming a secret), and is cut at 1,000 characters. A driver that
  cannot capture logs, or a capture that fails to start, leaves `capture` saying why; the other
  tools still work.
- **Crash symbolication.** Each crash has `symbolicated` and a `note` (host-symbols.ts). The
  build's symbols are `install_app`'s `symbols` (workspace-relative, must stay inside it, like
  `file`); after `install_app` installed another build than the env's `app_file`, only symbols
  found next to that build (the env's `symbols:` belong to the env's build and are not used, the
  note says so); else the session env's `symbols:` for the platform, else found next to the env's
  `app_file`: Android `mapping.txt` in the same directory or Gradle's
  `build/outputs/mapping/<variant>/mapping.txt` for an APK under `build/outputs/apk/<variant>/`,
  iOS `<App>.app.dSYM` next to the `.app` or `.ipa`. Android frames, exception class names (bare
  ones after `Caused by:`) and methods in NullPointerException messages are retraced in TypeScript
  from the R8 / ProGuard mapping (line ranges, inlined frames on their own lines, overloads sharing
  a range as one frame without a line; R8 synthesized and outline frames dropped, outline callsites
  and rewriteFrame applied); frames it does not know stay as captured. The mapping (at most 200 MB)
  is streamed and only the classes the crashes name are kept, in a small process-wide cache keyed
  by path, size and mtime. iOS frames of the dSYM's binary are symbolicated with `xcrun atos -o
  <DWARF binary> -arch <arch> -l <load address>` (argument arrays), on macOS only; elsewhere the
  trace stays as captured and the note says so. `-arch` is the crash's `Code Type:`, else the
  DWARF file's `lipo -archs`. At most 200 frames per image; a failed or timed-out atos call leaves
  its frames as captured with a note. `.ips` JSON and `Last Exception Backtrace: (0x...)` address
  lists are not parsed (noted). Without symbols the note names the env `symbols:` key. Notes name
  symbols workspace-relative (else by their env key), never by host path, and like the mapped text
  go through the session's scrub and token patterns. `symbolicateCrashes(session, crashes, opts)`
  is the one entry point for every tool that returns crashes.
- **UI tree.** `get_ui_tree { session, limit? }` waits for a stable screen and returns every node of
  it, children indented under their parent: `[index] role "text" label=".." hint=".." id=".."
  @(x,y,w,h) flags pkg=..`, nothing filtered out (containers, hidden or off-screen nodes, other
  windows), at most `limit` (default 500, at most 3,000) and 200,000 characters, every string
  through the session's scrub and cut at 200 characters, and no screenshot. A cut tree ends with
  how many nodes are not shown and whether a higher `limit` gets them. It is not an
  observation for `act_on_device`, whose indices come from the latest `observe_device` (a node `observe_device` does not
  list is acted on by a point inside its bounds).
- **Network.** `acquire_device { ..., captureNetwork: true }` (needs mitmdump 10.1+) on Android
  starts the run capture's mitmdump with its own private CA and points the device's proxy at it.
  Android apps do not trust that CA, so TLS passes through undecrypted and only plain HTTP is
  recorded; `get_network_requests` and `export_bug_report` say so, naming the servers (an app that
  ignores the system proxy, as Flutter's `HttpClient` does, is not seen at all, and both warn about that
  while the session has recorded nothing),
  `set_network_faults` refuses an `https://` rule and one for a server reached over HTTPS only, and
  `wait_for_condition` refuses to wait for an `https://` request. Without mitmdump, or on iOS without the user's `ios-network-capture` opt-in, the acquire is
  refused and the device given back. On iOS (opt-in) a simulator is captured with mitmdump's local
  mode after mitmproxy's CA (`~/.mitmproxy`, kept) is added to its keychain, and a real iPhone through
  a Wi-Fi proxy the user sets: mitmdump then listens on `0.0.0.0` (the server logs a warning) with
  proxy authentication (user `apollo`, a random password per session, kept in a 0600 htpasswd file
  and never on mitmdump's command line, shown once in `networkSetup.proxyPassword` and masked in
  every other result) and serves only the first address that authenticates. The result's
  `networkSetup` gives the address, port, credentials and steps, and `release_device`'s
  `reminder` (also after an idle or shutdown end, and in the server log) says to turn the proxy
  off. mitmdump loads the host addon `packages/network/addons/apollo_host.py`, which appends one
  line per finished request to a private live flows file, so
  `get_network_requests { session, since?, match?, failedOnly?, limit? }` reads the requests that finished since
  its last call, redacted as a run's HAR (env secrets, token-like query keys), without restarting
  mitmdump or touching the device proxy, and keeps them (at most 2,000 per session). It returns
  method, URL (also through the token patterns), status (0: no response), time, sizes and response
  type, since the last `act_on_device` call (default), the previous `get_network_requests` call (`last_read`) or the session
  began; capture problems are in `warnings` (with adb's server on another computer, also that the app's
  `localhost` leads to the computer running apollo-run, which `acquire_device`'s `next` says first), and so is what a result left out (requests over
  `limit`, requests the session no longer keeps). mitmdump is spawned with a stdin pipe
  the server holds: if the server dies, even by SIGKILL, mitmdump exits. `release_device` stops
  the capture, resets the proxy and deletes the CA (Android) and every capture file. Without
  `captureNetwork`, `capture` says how to turn it on. When mitmdump stops on its own, the next
  `observe_device`, `act_on_device` or `get_network_requests` resets the device proxy (so the device is not left offline), the
  capture stays stopped and `get_network_requests` says so.
  iOS capture (simulator and real iPhone, behind `ios-network-capture`): [docs/ios-network-capture.md](../../docs/ios-network-capture.md).
- **Network faults.** `set_network_faults { session, rules }` (the `network-faults` opt-in, a captured
  session) loads nothing new: with the opt-in, the host addon (`apollo_host.py`) also reads the
  session's private rules file, re-read whenever it changes. A
  rule (at most 20, first match wins) matches URL text and an optional method, and gives a
  `status` and/or `body` (answered without the server), `drop: true`, or a `delayMs` (at most 60 s).
  The call replaces the rules (`[]` clears them); release deletes them. Changed requests carry an
  `X-Apollo-Fault` header; `get_network_requests` marks every request a rule applied to `faulted` (also one only
  delayed whose server then failed); `faults` lists the active rules (the
  body by its size). Rules affect every app on a device whose whole traffic goes through the
  proxy (Android, a real iPhone), so there a `match` without a host (`/checkout`) is refused; only
  an iOS simulator's local capture takes a path alone.
- **Install app.** `install_app { session, file?, launch?, clearState? }` installs a build of the
  session's app with the driver's `installApp` (the same metadata checks as a run's `app_file`:
  platform, simulator or device build, minimum OS, and `expectedAppId` = the session's app, so
  another app's build is refused before anything is installed). Only an app a workspace env names
  (and no system app) is installed, whatever the `other-apps` opt-in allows `act_on_device` to drive. `file` is resolved from the
  workspace root and must stay inside it (real paths; the real path checked is the one installed);
  without it the session env's `app_file` for the device's platform. Results name the file
  relative to the workspace (an env `app_file` outside it as `app_file.<platform> of env <name>`),
  and a driver error has that file's path replaced the same way. `clearState` needs `launch`. A
  client that asks for progress is told at once, at each step and every 10 s what the call is doing:
  one with a 60 s request timeout keeps a long install only if it starts that timeout again at each
  notification. Then `launch_app` of the app (unless `launch: false`; `clearState`
  needs `clear-state`), and a fresh observation. Its time limit is 5 minutes, not 60 s. Restarting
  without a new build stays `act_on_device {type: "launch_app"}`.
- **Record.** `record_screen { session, command: "start" | "stop", maxDurationS? }` records the session's screen
  with the driver's recorder (Android scrcpy, iOS simulator simctl; a real iPhone cannot be
  recorded and is refused with the driver's reason) into `.apollo/recordings/<session>-<n>.mp4`
  (the first free n; the directory must stay inside the workspace). One recording at a time; it
  stops at `stop`, after `maxDurationS` seconds (default 180, at most 600; the next `stop` returns it) and
  at release, and is kept each way. The video is not masked: whatever the screen shows is in it;
  when an observation masked a secret value while it ran, `stop` returns a warning and
  `export_bug_report` marks that video as unmasked. A recorder whose stop hangs past 15 s is reported
  in `warnings`, and `start` is refused until its stop returns.
- **Export report.** `export_bug_report { session, title, file? }` writes one Markdown report under
  `.apollo/reports/` (`file` relative to it, `.md`; default `<yyyy-mm-dd>-<slug>.md`, the first
  free `-2`, `-3`... when taken; a named file that exists, or its screenshot, is refused). It holds
  the device and app (the version `install_app` installed), the recorded steps, crashes and the
  app's warning and error lines as `get_app_logs` returns them (since the session began; the agent's
  `last_read` mark is kept), failed requests of a `captureNetwork` session, the recordings, a final
  screenshot from a fresh observation saved as `<name>-final.png` (left out when `observe_device` would
  withhold it: a secret on screen), and `save_as_test`'s dry-run YAML. It is refused while another
  call of the session runs, and makes no directory or file before its content is gathered. The whole text goes through
  the session's mask before it is written.
- **Save as test.** Every `act_on_device` whose device actions all ran is recorded (at most 500 per session),
  each target described from the screen it was judged on: its text, label or hint, else its id,
  and a kind of element from its role (button, field, switch, ...), all through the session's
  scrub, and so are the action's own strings (typed text, URL, key, locale, app ids, permission
  names, each cut at 2,000 characters). A field is named by its label or hint, not its contents.
  A recorded step holding a `${variables|secrets|params|memory.*}` reference is left out with a
  warning, since the test would replace it; `name` and the assert texts may use references on purpose.
  `save_as_test { session, name, file, steps?, assert?, tags?, overwrite?,
  dryRun? }` turns them into a test: natural-language steps (`Tap the "Log in" button`, `Type
  "ada@example.com" in the "Email" field`), `device: {network: ...}` and `device: {biometric: ...}`
  for set_network and biometric, then one `assert:` step per check given in `assert` (`visible`,
  `not_visible`, `text_equals`, `checked`, `unchecked`, `enabled`, `disabled`, `app_in_foreground`
  with one app id). The
  YAML is compiled like a run compiles it (the session env) before anything is written; `file` is
  a relative `.yaml` or `.yml` path inside the tests directory (no `..`, `#`, absolute path, symlink
  out, dot directory, config, env, flows or suites, nor a file with an existing test's id in another extension or case),
  and an existing file is replaced only with `overwrite`, and only when it is a test (a test's shape). A masked value stays `***` and is named in
  `warnings`, and so is a target that was a bare point. `kill_app` directly followed by `launch_app` of the same
  app becomes one step, so no step ends with the app closed. `assertsHold` says, per
  check, whether it holds on the latest observation (judged as a run does, secrets masked). `dryRun` returns the YAML and the numbered
  `recorded` steps without writing.
- **Observe.** Waits for the screen to be stable, then returns the foreground app, the screen size
  and the agent's own element list (`formatObservation`, grounder mode: every visible element with
  text, a label, an id or a role worth acting on, at most 200 lines and 12,000 characters, then
  `(n more elements not listed: ...)` with what to do next: `get_ui_tree`, or scroll), as
  `[12] Button "Sign in" id="login" @(40,900,1000,120)`. Every observation has a `seq`; indices
  refer to the latest one. `leftApp` says when
  the foreground is outside the session's app, and `systemDialog` when a system dialog is in front
  (Android: the permission, install or system dialog package in the foreground; iOS:
  `com.apple.springboard` while a SpringBoard alert, sheet or popover is shown).
- **Screenshots.** A screenshot is an image block after the result (PNG or JPEG), and `screenshot`
  says what was done with it: `sent`, `mimeType`, `bytes`, the image's pixel `width` and `height`
  (read from its PNG or JPEG header, baseline or progressive; null when it cannot be read),
  `scale`, `quality` and a `note`. `scale` turns a position in the image into `screen` units, the
  units of element bounds and of `act_on_device`'s points: `screen` size over image size (an image with
  three pixels to a screen unit has 0.3333; one scaled down to half the screen's size has 2).
  It is computed for each image, never a constant, and is null when the size is unknown or the
  two axes disagree by more than 1% (an image taken in the other orientation). `observe_device` with
  `includeScreenshot` left out decides for itself (`autoScreenshot` in `host.ts`): it sends the
  image when the session has sent none yet, when the foreground app is not the one the last
  screenshot it sent showed (whichever tool sent it, so an `act_on_device` between two observations does
  not use the change up), and when the element list is sparse: fewer than 5 listed elements with
  a text, a label or a hint in the foreground app's own window (`describedElements`: an id alone
  does not count, since Android's framework containers all have one, nor does a System UI or
  keyboard element, nor one inside the iOS status bar). Otherwise only the element list is sent,
  and `screenshot.note` says so and names `includeScreenshot: true`. `true` always sends it,
  `false` never; `act_on_device` and `wait_for_condition` send one only when asked, and `install_app` none. A
  screenshot is never sent when a value on the screen was masked. One over 1.5 MiB is taken once
  more at JPEG quality 40 (`Driver.observeAtQuality`, the drivers' existing `quality` field) and
  sent with `quality: 40` when that one fits and its screen shows no masked value; otherwise
  `screenshot.note` says why none was sent.
- **Act.** `action` is one flat object, `type` and that action's fields
  (`act_on_device { session, action: { type: "tap", target: { index: 12 } } }`); `actions` is up to
  10 of them in place of it (Batches, below). The actions are the planner's (`ACTION_VARIANTS` in `@apollo-run/agent`: tap,
  long_press, input_text, erase_text, swipe (a scroll: the finger's direction), drag, pinch, back,
  home, hide_keyboard, press_key, rotate, deep_link, launch_app, kill_app, set_location,
  set_appearance, set_locale, set_permissions, set_network, biometric, wait), with each `target` /
  `to` an element `{ index }` or a point `{ x, y }` in screen units. On iOS `press_key` takes only
  `home`, `enter` / `return` and `delete` / `backspace`, and `hide_keyboard` works only when the
  keyboard has a dismiss key (an iPhone keyboard usually has none); otherwise the action fails. Its schema
  (`HostActionArg` in `host-action.ts`) is generated from those variants as one flat object
  with no `oneOf`, `anyOf`, `allOf`, `const` or `$ref`: `type` is an enum whose description has
  one line per action, and every other field is defined once, optional, with the actions that use
  it. A `null` in an optional field counts as left out. The action is then checked against its
  type's own strict rule (`hostAction`, the `HostAction` union): a field the type does
  not use, a missing one or a target that is not one element or one point fails with `invalid:`,
  naming the action and the field, with a valid call of that type
  (`act_on_device tap: \`text\` is not a field of tap (it takes \`target\`, \`repeat\`); leave it out. A valid
  tap call: {"session":"hs-…","action":{"type":"tap","target":{"index":12}}}`). A field no action
  has, or an action's field next to `session`, is an input validation error. The schema and the
  check are the two pieces a tool that takes actions is built from (both exported from `host.ts`;
  `hostAction` reads no session and no device), so a list of actions is an array of the same
  object, each checked the same way. The fields and checks
  are the planner's; the descriptions are the host's own (`HOST_ACTION_DESCRIPTIONS`,
  one per action, so a new planner action does not build without one): the planner's catalog is
  prompt text for a model that works toward a test's goal and copies `${secrets.*}` placeholders,
  and a host agent has no goal on this side and may use no placeholder. It becomes device
  actions as the live loop does (`intentToAction`: input_text with a target taps the field first, a
  swipe without one scrolls the whole screen, and with a keyboard up any swipe stays above it or,
  with too little room there, is refused). Before anything is performed, `act_on_device` observes the
  screen afresh, and judges the action on that observation, never on the last one the host saw
  (which may be stale, or missing): the foreground app, the system bars, and its targets. An index
  must be listed in the latest observation, and is checked against the fresh one
  (`validateTarget`, as pro does): found in place or moved, the action uses where it is now; gone or
  ambiguous, the call is refused and nothing is done. A point outside the screen is refused. Before
  each device action after the first (input_text with a target: the tap on the field, then the
  typing), `act_on_device` observes the screen again and judges the foreground on it as below: a tap that
  brought another app or a system dialog to the front stops the action there, and `error` says why.
  What changes between an observation and the device action right after it (a notification, a
  dialog that opens by itself, an app that starts itself) is not seen: the driver cannot make the
  check and the action one step, so that window stays open (on Android the app lock covers adb
  commands, not touches). A device error stops the action's remaining device actions and is
  returned in `error`; a fresh observation always follows (its screenshot only with
  `includeScreenshot`).
- **Batches.** `actions` (1 to 10) instead of `action` runs them in order in one call, with 20 s
  more for each action after the first. The placeholder and policy checks run on every action
  first: one refused there refuses the call, and nothing is performed. The first action is judged
  on a fresh observation, each later one on the stable observation after the one before it, with
  its `{ index }` targets looked up in the observation the agent named them from. A point of a
  later action runs only when the element that point named is still in place and still holds it
  (for a swipe or drag its scroll container may stand in for it, and for a swipe either may have
  new bounds). A later action that is refused there, or a device error, stops the batch: `error`
  names the action and `completed` counts those that ran through. One observation is returned,
  the last. `timings` says where the call's time went (observing, performing, settling; ms).
- **The session's app.** `app` must be the `app:` of one of the workspace's env files for the
  device's platform (default: the session env's app, and only devices of the platforms it names an
  app for are leased). A session needs an app: with none (no env, or none naming an app for the
  platform) `acquire_device` is refused before any device is leased, unless the user's
  `other-apps` or `leave-app` opt-in allows a session without one (then nothing may be
  launched). Any other app is refused unless `other-apps` allows it, and so are system apps and
  browsers (`SYSTEM_APP_IDS`: Android's settings, System UI, launchers, Play Store, phone and
  messages (AOSP, Google, Samsung), files, shell, permission and install prompts, Play services,
  Chrome, Firefox and other browsers, Apple's `com.apple.*` apps, and Chrome, Edge, Firefox, Brave
  and DuckDuckGo for iOS) even when an env names them, since env files come with the workspace.
  So releasing and acquiring again cannot widen the boundary. On Android the driver's device
  commands are locked to the app for the lease (`setLockedPackage`: adb commands on other packages
  are refused, and deep links open in the app only).
- **Policy.** The planner's ActionPolicy (`policyViolation`), with its defaults: `launch_app`,
  `kill_app` and `set_permissions` only for the session's app, and deep links, `set_permissions`,
  `clearState`, leaving the app (`home`, keys such as `app_switch`), device settings and biometrics
  refused unless the user-level config's `allow:` grants them (see Opt-ins above; read at acquire).
  No tool argument can widen it. No touch point of an action may lie in the system bars: a tap
  (repeated or not), a long press, input_text's tap on its field, the start of a swipe or drag, a
  pinch's centre and its two fingers (where the Android driver puts them: on a horizontal line
  through the centre, up to 90% of the way to the nearest edge). From the status bar a drag opens
  the notification shade and quick settings; from the navigation bar or home indicator a touch goes
  home or to the app switcher. A bar the observation shows is taken from it (Android's
  `statusBarBackground` / `navigationBarBackground` views and System UI's bars, iOS's status bar
  element), but never narrows a band below 60 units (a 1 px `statusBarBackground` does not open
  the top of the screen); one it does not show is estimated: the top 8% of the screen height and the
  bottom 8%, each at least 60 units (an iPhone's status bar is 54-62 of 852 pt, Android's 24 dp is
  5.8% of a landscape phone's height), and on Android in landscape also 6% of the width at each
  side (where a phone's 3-button bar goes). An element named by index whose tap point is in a bar
  but that reaches out of it is acted on at the middle of its part outside the bars, when a touch
  there lands on it or inside it (the last element in hierarchy order under the point); another
  element over that part makes it a refusal. The foreground app of the fresh observation is judged
  too: outside the session's app, only `back` or `launch_app` of the app is performed until it is
  back (the observation's `leftApp` says so), unless the user allows `leave-app`. A run differs: its
  tests may leave the app unless they set `stay_in_app: true`. Permission and install prompts
  and system dialogs (`android`) are inside (`HOST_SYSTEM_PACKAGES`), but only `tap` and `back` are
  performed on them; on a permission prompt only `back` (which dismisses it, denying the
  permission) unless the user allows `set-permissions`, since a tap may grant it. The `android`
  package also shows, up to API 33, the share chooser and app picker (ResolverActivity,
  ChooserActivity), which hand the app's content to another app: while it is in front only `back`
  is performed, and a tap only when it lands on an app-not-responding or crash dialog's button or
  inside one (`android:id/aerr_*`: close, wait, restart, report, app info, mute). From API 34 the
  chooser is `com.android.intentresolver`, another app. A keyboard is not a foreground app. On iOS
  the driver adds SpringBoard's alerts, sheets and popovers (permission prompts among them) to the
  hierarchy, each as a root of its own after the app's tree, but still reports the app as the
  foreground: while one is shown (`IOS_SYSTEM_ALERT_ROLE` roots; an alert of the app's own is
  inside its tree) nothing is performed without the user's `set-permissions` (iOS has no back that
  dismisses it, and any of them may be a permission prompt; `observe_device` still works, and the user can
  answer it on the device), and with it only a tap that lands on the alert. On Android, a touch
  point (as for the bars) on another app's window while the app keeps the focus, such as a
  heads-up notification, a bubble or an overlay, is refused: the driver's hierarchy holds every
  window with its package (`UiNode.package`) but in no z-order, so every shown node under the
  point counts; nodes of the session's apps, of the foreground (a system dialog has its own rules)
  and of a keyboard (`IME_PACKAGE`: input methods, Gboard, Samsung, SwiftKey, Baidu
  `com.baidu.input*`, OpenWnn, any package naming itself a keyboard; the driver does not report the
  device's default input method, so another keyboard counts as another app) are fine. These rules but the permission prompt's (and the iOS alert's
  without `set-permissions`) are lifted by `leave-app`. A refused action is a tool error; nothing
  reaches the device.
- **No secrets.** Host mode types no secrets: the host agent types only values it already knows,
  and secrets are for tests (`run_tests` with a test that uses `${secrets.*}` from its env file's
  `secrets:`). A `${secrets.*}` or
  `${memory.*}` placeholder in any string of an action (input_text's text, a deep link's url,
  set_permissions' entries, nested ones too) is refused before anything is observed or performed:
  "host mode does not type secrets; use a test with secrets: and run_tests". Nothing is resolved,
  so a host session never types a secret, and leaves none on a device. Defence in depth: the
  secret values of every env file of the workspace (not only the session's `env`: a name that does
  not exist is refused, else the workspace's default, dev or the only one), read from the server's
  environment at acquire, are masked in every result: the server's redactor takes those of 8
  characters or more (as a run's), and the session's own mask (`HostSession.mask`) every one of 3
  or more, the env loader's minimum (a 6-digit PIN), in their NFC and NFD forms and encoded forms
  too. A value under 8 characters is masked only as a whole word, where it is not next to a letter
  or digit: a PIN `1234` in `PIN: 1234`, not in `id:row-12345`; `shop` alone, not in `shopping`.
  Every node's text, label, hint and id and every `act_on_device` error and refusal (they may quote the
  screen) goes through both, before any of it is cut: a refusal quotes an element as the list
  does, each field masked and then cut to 80 characters, so a secret across the cut leaves no
  prefix. Package names are not scanned: the observation's `foregroundApp`, `leftApp` and
  `systemDialog`, and the package names a message quotes (the session's apps, system dialogs, and
  every app and window package an observation of the session showed) are kept as they are, so the
  agent is always told which app to go back to. An observation in which the text, label, hint or id
  of any node was masked, listed or not (one past the list's limits, hidden or off screen), sends
  no screenshot. That is decided in one pass over all of a screen's strings, joined by a NUL (no
  secret holds one; a text that changed is checked on its own), not one pass per string: a
  5,000-node screen with 40 secrets takes a few milliseconds. Residual: a secret the app itself
  shows only in part (a prefix left after `erase_text` with a count, a field that shows its last
  digits) does not match the value and is not masked; a value under 8 characters inside a longer
  word is not masked either. Host mode never types a secret, so this is only about what the app
  shows on its own. `launch_app` with clearState needs the user's `clear-state` opt-in like any
  other.
- **Known limitations.** On Android a heads-up notification (or a bubble, or another app's
  overlay) over the app makes a touch under it a refusal until it goes away
  (`foreignTouchRefusal`): the agent can `wait` and call `observe_device` again, or aim elsewhere on the screen.
  A tablet's taskbar (Android 12L and later on large screens) is the launcher's window along the
  bottom edge: a touch on it is refused the same way, so an element of the app under it is out of
  reach until the app scrolls it above the taskbar. Both are lifted by the user's `leave-app`
  opt-in.

### Diagnose

`diagnose_setup { platform? }` checks the machine as this server's runs and host sessions see it (its
working directory, HOME, environment and user config) and returns `schemaVersion` (1, the doctor
report's version: `apollo-run doctor --json` has the same) and `checks` in a fixed order, each
`{ id, title, platform, status, summary, fix }`, plus `ok` (no check failed), `counts` and `next`.
`platform` keeps that platform's checks and the common ones. The checks are `runDoctor` from
`@apollo-run/runner` (`src/doctor.ts`); this tool reports the user config's `limits:` and `allow:`
with this server's own limits, as `mcp-config`. `apollo-run doctor` runs the same checks from a
shell (`--json` prints the report as JSON), with `user-config` in place of `mcp-config`.

| Check | Fails or warns when, and the fix names |
| --- | --- |
| `node` | Node.js older than 22.12 (fail) |
| `workspace`, `env-files` | No workspace (warn), `apollo.config.yaml` does not parse (fail), an env file does not load (fail), a secret's variable is unset (warn: the secret and variable names) |
| `models` | No model configured (warn: `apollo-run run` needs one, this server does not), a role's provider key is unset (fail: the variable's name), the models config does not load (fail) |
| `adb`, `android-sdk` | adb missing, failing or timing out (platform-tools install, or `adb kill-server` for a server on this computer); `ANDROID_HOME` unset or without an emulator (warn) |
| `android-devices` | None connected, or none ready: unauthorized (accept the prompt), offline, booting; listed per device |
| `android-driver` | The driver APKs are not built (`scripts/build-drivers-android.sh`), or no checksum is pinned |
| `scrcpy` | Missing or failing (warn: no video) |
| `xcode`, `ios-simulators`, `ios-devices` | macOS only (`skip` elsewhere, `fail` for `xcode` when `platform: ios`): Xcode missing, older than 16, pointed at the Command Line Tools or its license not accepted; no simulator installed or booted (`xcrun simctl boot <udid>`); devicectl missing or a real device not ready (warn) |
| `ios-runner`, `ios-device-runner` | The XCUITest runner is not built or not pinned; no signed runner for real devices (warn, says whether `APOLLO_IOS_TEAM_ID` is set) |
| `mitmdump` | Missing, older than 10.1, or does not start (warn: only network capture needs it) |
| `mcp-config` | The user config's `limits:` section or `allow:` list is invalid (fail), or ignored, or the workspace config has an `allow:` (warn); else the limits and the `allow:` grants in force |

A platform's blocking problems (no adb, no ready device, no driver build, checks that timed out)
fail when that platform was asked for, or for Android off macOS; otherwise they warn, unless no
platform is usable (a ready device and none of its blocking problems), when they fail: an Android
device without driver APKs and no booted simulator on a Mac is `ok: false`. iOS is usable when one
kind of target is: a booted simulator with the simulator runner, or a ready real device with the
signed device runner. Then what blocks only the other kind (no booted simulator, no simulator
runner) is a warning, also when iOS was asked for: a real iPhone with its runner needs no
simulator. Every host command is
a version or list call through the devices package's Runner (`@apollo-run/security` `run`: argument
arrays, no shell), with a timeout (15 s, the device listing's getprop calls at most 10 s) and the
call's signal; adb runs through `Adb` and its shell allowlist, and devices are listed the way the
pool lists them. The whole diagnosis has a 60 s deadline: then the commands still running are
cancelled, the checks that finished are returned, and each unfinished group adds a
`<group>-timed-out` check (`android-timed-out` blocks Android). Nothing on the machine or a device
is changed, and the device pool is not created. Environment variables are named, never shown; the
registry redacts the result like any other.

### Adding a tool

Write it with `defineTool` (`src/tools/<name>.ts`), add it to `BUILTIN_TOOLS`
(`src/tools/index.ts`) and to its group in `TOOL_GROUP_TOOLS` (`src/tools/groups.ts`; a tool in no
group is exposed whatever `--tools` says, like the two always-on ones). The registry
(`src/registry.ts`) then:

- registers `input` strict: unknown keys and wrong types are a tool error before `run` is called.
  The top level is made strict for you; a nested object must be `z.strictObject(...)`, or
  registration fails and names its path;
- requires `input` and `output` to convert to JSON Schema, as `tools/list` does (no transforms in
  `output`, no dates; a recursive schema goes through one shared `z.lazy`);
- redacts every string value of the result first, then validates it against `output` and drops
  keys `output` does not declare. Keys are never renamed: a key with a secret in it, or a result
  that no longer matches `output` once its secrets are masked, is a generic tool error (the details,
  redacted, go to stderr);
- turns a thrown error into `isError` with a redacted message (never a stack), logged to stderr;
- passes `ctx.signal`, aborted when the client cancels the call or the server shuts down. At
  shutdown the process waits for `run` to settle (at most 5 s), so clean up after the abort, then
  return or throw;
- passes `ctx.addSecret(value)`: a secret the tool loads (from the workspace's secrets file, say) is
  masked from then on in every result, error and log line;
- passes `ctx.progress(update)` when the client sent a `progressToken` (undefined otherwise): it
  sends redacted progress notifications with an increasing `progress`, and nothing once the call
  has returned;
- passes `ctx.attachImage({ data, mimeType })`: an image content block sent after the JSON text (at
  most 4 per call, 2 MiB each; dropped when the call fails, and when redaction masked any string
  of the result, since the masked value may be on the image too). It is not redacted, so attach
  only images that may be shown;
- passes `ctx.runs`, the server's `RunService` (runs and the device pool), one per process.
  `createServer` builds one unless `deps.runs` is given, and then requires `deps.shutdown` (in its
  type and at runtime): that signal is what cancels the runs and releases the pool.

Names are lower snake case, a verb and what it acts on (`get_app_logs`, not `logs`): next to other
servers' tools the name alone has to say what the tool does. A description may be a function of
`has(name)`, so that it points at a tool of another group only on a server that exposes it
(`list_devices` names `run_tests` that way); `tool-names.test.ts` checks every selection. All four hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
`openWorldHint`) are required, so every tool states what it changes; they follow the rules under
[Tools](#tools) (**Hints**), and a new tool needs a row in `tool-text.test.ts`. A tool that returns
text of the app under test ends its description with `appContent(...)` (`tools/app-content.ts`).

## Trust model

- **Who can call tools.** Only the host agent that started the process: stdio, no network
  listener, no auth. The caller is a local process running as the same OS user with the same
  rights. A remote HTTP transport is out of scope until it has authentication.
- **Arguments are untrusted.** A model chooses them. Every tool validates its input with zod
  (strict objects; at most 10,000 array elements and object members per call). Tools that take
  paths confine them to the workspace (`safeJoin`; `inspect_trace` reads only below the run's
  directory, through `openInside`); processes are spawned with argument
  arrays, never shell strings, and device commands go through the adb allowlist
  (`@apollo-run/security`).
- **Gating.** `run_tests` drives a real device (launch the app under test, tap,
  type, change its state) and spends model money, so it declares `destructiveHint: true` and `openWorldHint: true`:
  hosts ask the user before calling it unless the user allowed the tool. That permission is the
  opt-in. There is no `confirm: true` argument: the model fills in arguments, so it would gate
  nothing. What the server enforces itself, whatever the host does: every run has a cost limit no
  higher than the user's (default 20 USD), the runs of one server spend no more than the user's
  `max_server_cost_usd` together (when set), at most `max_concurrent_runs` runs at a time (1 unless the user raised it), no models-config path, no
  agent opt-ins (`apollo-run run --allow`: a run gets only the user-level config's `allow:`, under the
  CLI's trust rule), and env, suite and test arguments that cannot name a file outside the
  workspace. `act_on_device` taps and types in the app, so it is destructive and open-world too (the app may
  reach the network); it spends nothing, and the planner's policy, widened only by the user-level
  config's `allow:`, keeps it inside the session's app. `install_app` replaces the installed build
  and launches it, so it is destructive and open-world as well. `acquire_device` is destructive too
  (it clears the Android log buffer, and `captureNetwork` replaces the device's HTTP proxy), and so
  is `set_network_faults` (it makes requests of every app on the device fail). `release_device` is not
  (it gives back what the session took). `stop_run` is not marked destructive (stopping is
  the safe direction) and `get_run`, `list_tests`, `inspect_trace`, `list_devices`, `observe_device`,
  `get_ui_tree`, `get_app_logs`, `get_network_requests`, `wait_for_condition` and `get_app_state` are read-only.
  Hints are not a security boundary.
- **Secrets.** Tools never return env or secret values, and results are filtered to their declared
  schema. Every string of a tool result, tool error text and stderr logs (crashes included) pass
  through one redactor. It masks the values (8 chars or more) of credential-like env vars: names
  containing `KEY`, `TOKEN`, `SECRET`, `PASS`, `PWD`, `AUTH`, `SESSION`, `COOKIE`, `PRIVATE`,
  `CREDENTIAL`, `DSN`, or a `PAT` word (`GITHUB_PAT`), but not `PWD`, `OLDPWD`, `*_PATH`,
  `GIT_AUTHOR_*` or `GIT_CONFIG_KEY_<n>`. It also masks the password of any `scheme://user:password@`
  URL, in any text (the password never runs past `"`, `,`, whitespace or `/`, so JSON and lists
  around it stay intact; the match is linear in the text's length) and, taken from any env var's
  URL value, wherever it appears. Tools add
  secrets learned at runtime with `ctx.addSecret(value)` (8 chars or more, like env values).
- **stdout is the protocol.** Only JSON-RPC goes to stdout. Logs go to stderr, `console.*` is
  rerouted to stderr, and the SDK's own diagnostics are sent to stderr.

## Tests

`npm test` (or `npm test -w @apollo-run/mcp` after `npm run build`) runs them all; none needs a
device, a model key or the network.

- Per tool, in process: the official client over an in-memory transport, a temp workspace, a fake
  device pool (FakeApp) and scripted models (`runs.test.ts`, `trace.test.ts`, `host.test.ts`,
  `diagnose.test.ts`, `server.test.ts`).
- Over a real pipe: `stdio.test.ts` spawns `dist/bin.js` (protocol eras, stdout, signals, crashes).
  `e2e.test.ts` spawns `dist/fixtures/e2e-bin.js`, the same `main()` with a fake pool of
  emulators, scripted models and a host with no adb passed in as `RunServiceOptions` (no
  environment hook in the shipped bin), and drives it with the official client: tools/list,
  runs polled to the end, inspect_trace, stop_run, diagnose_setup, host mode, a server narrowed with
  `--tools`, and shutdown on stdin
  close and SIGTERM with every device and the pool released (the fake pool logs to a file).
- `tool-text.test.ts` checks the text an agent reads through `tools/list`: `act_on_device`'s action
  descriptions, the app-content clause, the notes on cut results, and the four hints of every tool.
  It also holds the byte budget: the name, description and input schema of the two always-on
  tools (1,200 bytes), of each group (`tests` 10,300, `device` 17,600, `debug` 9,750) and of
  `act_on_device` alone (6,300) must fit, and so must what a server lists for every valid `--tools`
  selection (the sum of its parts: 38,850 for all 24 tools). A description that grows past a
  ceiling fails with the size and the largest tools. Shorten the text, or raise the ceiling on purpose. Policy
  belongs in the refusal (what was refused, why, and which opt-in in the user-level config's
  `allow:` lifts it), not in every description.
- `host-action.test.ts` checks the flat schema of `act_on_device`'s `action` (no union keyword; every planner
  action type and field in it), the per-type check behind it, and the two used together on a list
  of actions; `image-size.test.ts` reads real PNG and JPEG
  headers; `host-screenshot.test.ts` covers the size and scale a screenshot comes with, the
  automatic screenshot of `observe_device` and the lower-quality retake.
- `tool-groups.test.ts` covers `--tools`: which tools each selection lists, that a tool of a
  disabled group is an unknown tool, and that the instructions, `get_server_info` and every pointer
  from one group at another follow the selection.
- `tool-names.test.ts` fails when a text names a tool the server does not have: what a host loads
  (instructions, titles, descriptions, argument descriptions, for every `--tools` selection), this
  package's sources (errors, hints, comments), the CLI's MCP help, the skills, the docs, the
  READMEs and the OpenSpec specs. A name counts when it is written `mcp__apollo__<name>`, starts
  with a verb tools start with (`get_`, `set_`, ...), or is a name a tool had before
  (`observe` is `observe_device`) written as a tool. What looks like a tool name and is none (`set_location`, an action type) goes
  on the test's `NOT_TOOLS` list.
- `mcp-spec.test.ts` maps every scenario of the spec to the tests that prove it and fails when a
  scenario or a named test is missing.

## Design notes

- The installer and the tool groups have subpaths of their own, `@apollo-run/mcp/install` and
  `@apollo-run/mcp/tool-groups`, whose modules import only Node's: `apollo-run mcp install` and
  `uninstall` load them and not the server, its SDK or the runner (`packages/cli/src/help.test.ts`
  checks what each command loads). `mcp serve` loads the package itself.
- SDK: `@modelcontextprotocol/server` v2, the stable line that replaces `@modelcontextprotocol/sdk`
  (v1 is in maintenance and does not implement the 2026-07-28 spec). `serveStdio` picks the protocol
  era per connection and builds the server with `createServer`. `@modelcontextprotocol/client` is a
  dev dependency, for tests only.
- Checking and stopping a run are two tools, `get_run` (read-only) and `stop_run`, so hosts can allow polling without allowing
  anything else.
