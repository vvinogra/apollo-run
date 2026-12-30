# @apollo-run/cli

The `apollo-run` command line.

See `openspec/specs/` for the requirements this package implements.

## Help, errors and startup

- `apollo-run --help` (also `-h`, `help`) is a short overview: the commands, three examples, the help
  topics, the public environment variables, and the docs and issues links. `apollo-run` with no
  arguments prints it to stderr and exits 2.
- Every command and `mcp` subcommand has its own page with examples: `apollo-run <command> --help`,
  `-h` or `--help` anywhere after the command (it wins over every other argument), or
  `apollo-run help <command>` (`apollo-run help mcp install`). `apollo-run run --help` has every run
  flag, the environment variables and the exit codes.
- `apollo-run help <topic>` explains what is not one command's options: `cache`, `install`, `allow`,
  `reset`, `video`, `signals`, `exit-codes`, `json`, `environment`.
- `apollo-run -V` prints the version (also `--version`, `version`, `-v`).
- A usage error is two lines on stderr and exit code 2: what is wrong, then which `--help` to run.
  A command, subcommand or flag that does not exist gets the closest real one when it is a likely
  typo (`apollo-run: unknown command "rnu". Did you mean "run"?`,
  `apollo-run run: unknown option "--platfrom". Did you mean "--platform"?`); a missing value
  (`--env needs a value`), a value on a flag that takes none and an unexpected argument each say so.
- Every error has one form: `apollo-run <command>: <message>` on stderr, then a hint on its own
  line when there is one (`errorText` in `args.ts`; errors that share a hint share one hint line).
  A warning is `warning: <message>`. The exit code is not printed.
- A flag that takes one value may be given once: parseArgs would keep the last one and say
  nothing, so `parseFlags` makes a second one a usage error. `--tag`, `--exclude-tag`,
  `--device`, `--allow` and `--tools` add to a list and may repeat.
- Every error has a stable code, from one catalogue (`@apollo-run/runner/error-codes`). Text does
  not show it (text is for people; `--debug` adds an `error code <code>: ...` line); `--json` does.
- `--json` on `run`, `list`, `devices` and `doctor` means stdout is exactly one JSON document,
  also when the command fails: its own document, or the error document
  `{ schemaVersion, exitCode, error: { code, message, hint, retryable } }`, a usage error included.
  The usage error is written without loading anything (`usageError` in `args.ts` has the two codes
  the entry needs, and a test holds them to the catalogue), so it stays as fast as `--help`.
  [docs/machine-readable-output.md](../../docs/machine-readable-output.md) has the documents, the
  schemas and the code table; `apollo-run help json` the short version.
- Every command takes `--debug`, also before the command (`apollo-run --debug doctor`), and
  `APOLLO_DEBUG=1` does the same: diagnostic lines on stderr, each `debug: +<seconds>s <text>` with
  the time since the command started. A run logs what it loaded and from where, the model of each
  role, devices and leases, each step, model call, retry and report write (never a prompt, a
  screenshot or a secret: every line goes through the run's scrubber). `doctor` logs every host
  command with its exit code and time, `devices` the adb commands of the listing, `list`, `init`
  and `mcp serve` what they loaded. stdout is the same with and without it.
- An unexpected error (a bug, not a usage error) prints its message, how to get the stack trace
  (`--debug` or `APOLLO_DEBUG=1`) and where to report it, and exits 2; with debug on it prints the
  stack trace and its causes.
- The entry (`main.ts`) imports only node's own modules, the help pages (`help.ts`), the argument
  parser (`args.ts`) and the output helpers (`output.ts`: the debug log, the run's progress
  output). `--version`, the help pages and a mistyped command or flag start as fast as
  node does; each command imports the runner, the device drivers or the MCP server only after its
  flags are checked. Keep it that way: add what a command needs as an `import()` inside its path, and
  keep the lists `help.ts` copies from other packages in step (help.test.ts checks them).

## `apollo-run init`

Starts a workspace in the current directory: `.apollo/env/dev.yaml` (the app ids) and `.apollo/tests/smoke/app-opens.yaml`, a
first test. An `apollo.config.yaml` already there decides the folders (`paths:`). It never
overwrites a file. `--model <provider/model>` also writes the user-level models config
(`~/.config/apollo/config.yaml`) when that file does not exist yet. It refuses the home directory
and a directory inside another workspace (exit 2). The next steps are about the files that are
there: an app id is looked for only when the env file is new (a `--android` or `--ios` that a kept
file does not hold is reported as not written), replacing the placeholder is asked for only while
the env file holds it, and naming a model only while neither `APOLLO_MODEL` nor the models config a
run would read names one. A `.yml` env file or test counts as the `.yaml` init would write.

The app ids come from `--android` and `--ios`, else from the project: the `applicationId` of the
Android app module's Gradle file (Groovy or Kotlin DSL, with its flavors and build-type suffixes)
and the `PRODUCT_BUNDLE_IDENTIFIER` of the Xcode project's app target (test targets, extensions and
unresolved `$(...)` values left out). It looks up to three levels down, skipping `node_modules`,
`Pods` and build output, so native projects and the Flutter and React Native layouts
(`android/app/build.gradle(.kts)`, `ios/Runner.xcodeproj`, `ios/<Name>.xcodeproj`) are all found.
With several candidates it asks which one on the terminal, or uses the first and lists the rest when
there is no terminal. With none, the env file gets the placeholder `com.example.app`.

```bash
apollo-run init --model anthropic/claude-sonnet-5-5
```

## `apollo-run list [paths...]`

Lists the tests as `apollo-run run` would compile them (id, file, tags, platforms or device roles)
and the suites with their names and descriptions, without running anything, taking a device or
model or reading a secret. Paths, `--suite`, `--tag`, `--exclude-tag`, `--platform` and `--env`
select and compile as they do for `run`, through the same code (`loadSelected` in
`@apollo-run/spec`), so a listing shows what that run would take. A file that does not compile and
two files with one test id are listed as problems, and the command exits 2; a test the selection
leaves out is not checked. What a listed test loads with but likely does not check (a flow call
that does nothing on its platform, say) is a `warning:` line on stderr and, with `--json`, in
`warnings`. With none of paths, `--suite`, `--tag`, `--exclude-tag` and
`--platform`, every suite file (it must load and name tests), flow and env file is checked too.
In a folder that holds more than one kind of file (the workspace root, or one folder for two of
tests, flows, env and suites), only a file with a `tests:` key is listed as a suite, env files are
not checked on their own, and flows are not either, except the files with a `steps:` key in a
folder shared only with suites or env files.
`--json` prints the MCP `list_tests` shape plus `suiteDetails`, with `schemaVersion` (1) as its
first key. A path or suite that names no test, a suite that does not load, or no workspace, is an
error (with `--json`, the error document).

## `apollo-run devices`

Lists the devices this machine can test on (id, platform, kind, name, OS, state) with the device
pool `run` uses. `--platform android|ios` lists one platform without calling the other's tools;
`--json` prints `{ "schemaVersion": 1, "devices": [...] }`. Pass an id to `run --device`. When the
devices cannot be listed it exits 3 (code `device_listing_failed`).

## `apollo-run doctor`

Checks this machine and says how to fix each problem: Node.js, the workspace and env files, the
models config and provider keys (names only), the user-level config's `limits:` and `allow:` (an
unknown key or name fails; a section a run would ignore warns), adb, the Android SDK and
devices, the driver builds, scrcpy, Xcode, iOS simulators and devices, and mitmdump. The checks are
the MCP server's `diagnose_setup` (which reports the user config with its own limits, as
`mcp-config`); nothing is changed. `--platform android|ios` limits them, `--json`
prints the report as JSON (its first key is `schemaVersion`, 1). Exits 0 when no check failed (warnings allowed), 1 when one failed.

## `apollo-run run [paths...]`

Runs the selected tests (all tests when no paths are given) and writes `junit.xml`, `summary.md`,
`summary.json` and per-test `tests/<id>/events.jsonl` (plus screenshots) to `--artifacts`
(default `./artifacts`). Run `apollo-run run --help` for the flags. Exit codes: 0 passed, 1 a test failed,
2 usage or config error, 3 a test errored (no device, a device, driver or install failure, a refused
action), 4 stopped (the run cost limit or a cancel), 130 on a second Ctrl-C. When several apply the
first of 2, 4, 3, 1 wins. `summary.json` (`schemaVersion: 2`) carries it as `exitCode` and
`outcome` (`passed`, `failed`, `config_error`, `infra_error`, `stopped`); its fields and JSON Schema
are in [docs/summary-json.md](../../docs/summary-json.md). A run whose configuration fails (exit 2
before any test starts) writes nothing: no artifacts directory is created, and an earlier run's
reports are left as they were.

While the tests run, one line goes to stderr when a test starts, when a failed attempt is retried
and when a test finishes: `[3/12] auth/login: passed in 42s, $0.01 on emulator-5554 (android)`. The
position is the test's place in the run's order, so the lines of shards can be told apart. They
are plain text; when stderr is a terminal the status word is coloured (not with `NO_COLOR`) and a
transient last line shows the step each running test is on (`output.ts` erases it before any other
line is written and draws it again after; neither with `TERM=dumb`). `--quiet` (`-q`) drops the
progress lines, the informational lines on stdout (`models:`, `allow:`, `skipped <id>:`) and the
next steps, never a warning, an error, the totals or the report paths.

The run ends with: the totals and the report paths (stdout), each problem as an error (stderr),
and after a run that did not pass and wrote its reports, up to three next steps (stderr): where
the summary is, `apollo-run report <dir>` and `apollo-run run --last-failed`.

`--json` moves everything above to stderr and writes one JSON document to stdout after the devices
are released: the run's result (`runResultJson` in the runner; `outcome`, `exitCode`, totals, the
tests that did not pass, the problems with their codes, the report paths, `next`). A configuration
error is a result too (`outcome: config_error`); only a usage error, `--last-failed` with no usable
summary and an unexpected error print the error document.

`--dry-run` prints the plan instead of running (`dryRunFromOptions` in the runner, which calls the
same `resolveRun` a run starts with, so the two cannot disagree on a problem): the workspace and
env, the selected and skipped tests, the models, the limits, the devices and whether each test has
a usable one. It leases no device, installs nothing, calls no model and writes nothing; it exits
0, or 2 or 3 as the run would before its first test. `run-plan-text.ts` lays the plan out as text;
with `--json` it is one JSON document. It also reads the `app_file` builds the run would install
(exit 3, `app_file_invalid`, when one is missing, is not a build or is another app) and checks that
the artifacts directory can be made and written (`reports_write_failed`).

`summary.json` is written when the run's first test asks for a device and again after every test,
with `"state": "running"` until the final file (`"done"`); `junit.xml` and `summary.md` are removed
at that first write and written at the end.

`--last-failed` runs only the tests that did not pass in the previous run, read from `summary.json`
in the artifacts dir: status `failed` or `error`, `skipped` except for the platform asked for (not
finished by a killed run, not started by a stopped one, or no device of its platform connected,
`noDevice: true`), and `flaky` with `--strict`. A test listed for any other reason than a missing
device is not skipped for one: it ends as `not run: no device` (exit 3). A params row is found by
its values, so reordered rows do not rerun another one; when no row has them, the rows the previous
run did not list run, with a warning. The other selectors narrow it. No usable summary is an error (exit 2, code `no_previous_run`); nothing left to rerun is a line
on stdout and exit 0, with the previous reports untouched; a test that no longer exists is a
warning. The rerun's reports replace the previous ones, so the next `--last-failed` reruns what
still does not pass. What a narrowed rerun left out (paths, `--suite`, tags, `--platform`) did not
pass either: it is kept in the new `summary.json` under `notRerun` and rerun by a later one.

`--cache replay|update|off` sets the replay cache mode (default `replay`). `--device <id>` may be
repeated: the run leases only those devices, shards share them, and a multi-device test leases one
per role (it needs as many as it has roles). Without `--platform`, the run is planned for their
platform when they all have one.

Limits: the user-level config's `limits:` section (`max_run_cost_usd`, `max_cost_usd`, `timeout_s`,
`max_actions`) sets ceilings that `--max-run-cost-usd`, `--max-cost-usd`, `--timeout-s` and
`--max-actions` may only lower. The MCP server reads the same section.

Selection: `--suite <name|file>` runs a suite, by name from the suites dir (`smoke` is
`.apollo/suites/smoke.yaml`) or by a file path relative to the current directory (any value with a
`/` or a `.yaml`/`.yml` ending: `--suite smoke.yaml` is `./smoke.yaml`); test paths, `--tag` and
`--exclude-tag` narrow it. When the tag filters leave out every test, the run exits 2 with a `spec`
problem such as `no test matches --tag nosuch (2 left out by tag filters)`.

With `--platform`, a test whose `platforms:` exclude it is skipped: a `skipped <id>: <reason>` line
on stdout, a `<skipped message="<reason>"/>` testcase in `junit.xml`, a `skipped` row in
`summary.md` and an entry with status `skipped` and type `platform` in `summary.json` (counted in
`totals.skipped` and `totals.platformSkipped`). `--device` without `--platform` does the same for
the device's platform, as the device pool lists it (a device it does not list is a `device <id> not
found` error). With neither, a test whose `platforms:` lists one platform (or a device role pinned
to one) leases only a device of it; the devices are listed once before the first lease, and when
none of that platform is usable, the test is skipped the same way, with the reason `test runs on
ios only; no ios device connected; connect or boot one, or pass --platform android to run only the
android tests` (the `--platform` hint only when the other platform has a usable device). A device
counts when a lease takes it or waits for it: ready, booting or offline, busy or not. A shut-down
simulator (Xcode lists every one) or an unauthorized or needs-action device does not, as a lease
fails on it at once; the reason then names the devices (the first three, by id, never by name) and
what to do about each (`no usable ios device (sim-1 is shut down: boot it first; phone-2 is
unauthorized: not paired: unlock the device and tap Trust); connect or boot one, ...`). A skip does
not change the exit code, unless `--fail-on-no-device` is given: then a test skipped for lack of a
connected device makes the run exit 3 (the other tests still run). A run whose every test was skipped for lack of a connected device exits 3,
with a problem that names the platforms with no usable device; one where `--platform` or `--device`
leaves no test to run exits 2 (`no_test_matched`). Ctrl-C while the devices are listed
cancels the run without waiting for discovery to time out.

Ctrl-C (or SIGTERM):

- The first cancels the run (`apollo-run: cancelling the run (stopping the devices, writing
  reports)`). The device drivers stop at once on that signal (their on-device driver processes,
  port forwards and recorders), so the step in progress is cut short instead of finishing. No
  more tests start, each started test's artifacts and the reports are written, and the run exits
  4 (stopped). A driver that died is replaced where a setting it changed needs it, while the rest
  is released.
- A second one exits 130 without waiting for the run, once the device pool has released its
  devices (at most 2 s), no driver is replaced any more, and one that hangs is waited for at most
  1 s. A runner, screen recorder or log stream still running then is killed before the exit
  (SIGKILL). So does one that comes while the devices are released at the end of the run.

A reader of stdout or stderr that leaves without a signal (`apollo-run run | head -1`) cancels the
run the same way: the devices are released, the reports written, exit 4. A signal that comes after
it still counts as the first.

Models config (one source, never merged; see SECURITY.md, "LLM credentials"):

1. `--models <file>`: trusted, unless the file (its path or its realpath) is inside the workspace.
2. `$XDG_CONFIG_HOME/apollo/config.yaml` (default `~/.config/apollo/config.yaml`): trusted, unless
   it is inside the workspace. Skipped when neither XDG_CONFIG_HOME nor HOME is an absolute path.
3. The `models:` section of the workspace `apollo.config.yaml`: untrusted.

"Inside the workspace" includes the whole git checkout that holds it (the nearest ancestor of the
workspace with a `.git`), so HOME or XDG_CONFIG_HOME pointing anywhere into the checkout does not
make a config file trusted. When no workspace loads (its `apollo.config.yaml` is invalid, or there
is none), the directory it would be loaded from and the git checkout of the cwd count instead, for
the models config and `allow:` alike (the MCP server's `diagnose_setup` too). A home
directory that is part of a workspace (a copy of a checkout without `.git`, such as a container
whose HOME is, or is inside, the repository: `apollo.config.yaml` in it, its `.apollo/` holding
`tests/`, `flows/`, `env/` or `suites/`, or either marker above it) counts as inside too, whatever
the cwd, although `~/.apollo/` alone never makes HOME a workspace.

Models config keys are snake_case in every file (`timeout_ms`, `base_url`, `api_key_env`,
`headers_env`, `reasoning_effort`, `max_attempts`, ...); a camelCase key is an error that names its
snake_case spelling. A config file without a `models:` section is the models config itself, minus
its `limits:` section (above) and its `allow:` key (below). An
`allow:` in a `--models` file grants nothing: it is ignored with a warning.

Agent opt-ins (`--allow <list>`, comma-separated, repeat to add): by default the agent may not
clear the app's data (`launch_app` with `clearState`: `clear-state`), change device-wide settings
(rotate, location, appearance, locale, network: `device-settings`), answer fingerprint or Face ID
prompts (`biometrics`), open deep links (`deep-links`) or set permissions itself
(`set-permissions`). A test may leave the app without an opt-in (tap Allow on a permission dialog,
open Settings, go to the home screen) unless its file has `stay_in_app: true`. `leave-app`,
`other-apps` (a session for an app no env names), `network-faults` and `ios-network-capture` are for
the MCP server's host mode only and change nothing for a run; `--allow` with one of the last three says
so in a warning. An unknown name is a usage error that lists
the valid ones. The user-level config can grant them too, with a top-level `allow:` list (or comma-separated string);
it is merged with `--allow`, and the run prints the result (`allow: ...`). The workspace
`apollo.config.yaml` arrives through pull requests and cannot grant them: an `allow:` there, or in
a user-level config inside the workspace or its git checkout (or a symlink into it), is ignored
with a warning. The list is defined once (`ALLOW_NAMES` in `@apollo-run/runner`): the MCP server's
runs and its host mode read the same user-level `allow:`, under the same trust rule, and take no
opt-in from tool input.
Replayed steps keep the default policy: a cached action that needs an opt-in is a miss and runs
live.

```yaml
# ~/.config/apollo/config.yaml
allow: [clear-state, biometrics]
models:
  default: openai/gpt-5
```

Device reset: after a test that stopped part-way or may have left a driver call running (a timeout,
a cancel, a cost or action limit, any error, a teardown that stopped part-way), the device is reset
as it is given back (`pool.release(driver, { reset: true })`): the driver stops, the apps the test
launched are force-stopped and the device goes to its home screen. A pass or a failed verdict (an
assertion's or the agent's) gives the device back as it is. A retry leases a device only after that
reset. When a reset fails, or the on-device driver could not be confirmed stopped, a warning names
the device (and its role in a multi-device test) and the pool does not lease it again for the rest
of the run; a test left with no device is `not run: no device` (exit 3), with why the reset failed.
The warning is also in `summary.json` (`problems`, with `warning: true`) and in the test's
`<system-err>` in `junit.xml`; it does not change the exit code by itself. The quarantine lasts for
this run only: another `apollo-run run` may lease the device. A cleanup error on release is only a
warning on stderr: the device stays in use.

Screenshots cannot be scrubbed. Once a test's events reference a secret (a step whose text uses
`${secrets.x}`, a typed secret, or a masked secret value), its later screenshots are not written:
the event records `{ omitted: 'secret' }`. A secret the app shows on its own, without the test
referencing it, is not detected, so treat kept screenshots as sensitive.

Video (`--record-video`, off by default): each test attempt's screen is recorded from before its
first step (setup included) to after its teardown, as `video.mp4` next to the attempt's
`events.jsonl` (`video-<role>.mp4` per role of a multi-device test), and listed in the test's
artifacts. The `video` event gives its start and stop-request times and every `step-start` its
own (`at`), so the report viewer can play the video in step with the steps. Android records with
scrcpy (it must be installed), iOS simulators with `simctl io recordVideo`; real iOS devices
cannot record. A device that cannot record, or a recorder that fails, does not answer within
10 s or does not stop cleanly, is a `recording` event and a `warning:` line on stderr: the test
runs and is judged as it would be without recording. The test's timeout is paused while
recordings start and stop (its duration still counts that time), and a run cancel stops waiting
for a start.

A video holds every frame of the attempt and cannot be scrubbed:

- A test that uses secrets (`${secrets.x}` in any step, TOTP seeds or inbox credentials a device
  step reads, or a one-time code it saves with `save_as`) is not recorded at all: one `recording`
  warning, `not recorded: the test uses secrets`.
- A recording is written as a dot-file, `.video.mp4.part`, which the report server never serves.
  The sink renames it to `video.mp4` only at the end of the attempt, after a clean `video` event,
  and only when no line of the attempt (the result included) held a secret placeholder (a secret
  value the app showed and the scrubber masked): the first such line deletes the attempt's
  recordings at once, while they are still recorded, and the `video` event then records
  `{ omitted: 'secret' }`, as for screenshots.
- A recording that did not stop cleanly, or whose start failed or timed out, is deleted. The
  first Ctrl-C (or SIGTERM) stops the recorders and cancels the run, and each attempt's sink still
  finishes: a recording is kept or deleted as above. When the process exits first (a second
  Ctrl-C, or CI's cancel sending SIGINT then SIGTERM, while the driver finalises its recording),
  the file stays a dot-file and is deleted when the attempt's dir is next used, as is a video an
  earlier run kept there. A rename or delete that fails is a `warning:` line, and the event's line
  is still written (`{ omitted: 'error' }`).
- Windows: the dot-name does not hide the file (only the report server refuses it), and a file
  the recorder still has open cannot be deleted (EBUSY): a `warning:` line, and the sink deletes
  it when the attempt finishes.
- Remembered values (`${memory.x}`) do not stop a recording, nor the screenshots taken from
  their `remember` step on: they are not secrets. When the attempt finishes, its `events.jsonl` is
  rewritten with every remembered value masked, also in the events written before the value was
  read (each line written in full, then renamed over the old file), and a screenshot from before
  the read whose screen showed the value as text is deleted (its event keeps
  `{ omitted: 'memory' }`). Its video then shows the same frames, so it is deleted too, and the
  `video` event records `{ omitted: 'memory' }`. The HAR of `--capture-network` and the test's
  network summary are masked the same way. A value one attempt read can be on screen in another
  (one that failed before its `remember` step): once a test's attempts end, every attempt is masked
  again with the values all of them remembered, and the rerun failures and the test's problems
  (a retry's error message) in the reports and on stderr too. Each masked attempt's result line
  names the keys it was masked for, never the values: `memoryMasked: ["code"]`. A runner error
  after a `remember` step still masks. A process that exits before the attempt finishes, or a
  rewrite that fails (a warning), leaves the file as it was written, with the keys of its last
  rewrite (none before one); a value the app sent URL-encoded is not masked in the HAR.

## `apollo-run report [dir]`

Serves a run's artifacts directory (default `./artifacts`) in the local report viewer
(`@apollo-run/report-web`): it listens on 127.0.0.1 only, prints the URL to open, which holds a
random token, and keeps serving until Ctrl-C or SIGTERM, then exits 0. `--port <n>` picks the port
(1 to 65535; a free one by default). A directory that is not there, a bad port, more than one
directory or a viewer that cannot start exits 2.

## `apollo-run mcp serve | install | uninstall`

`apollo-run mcp serve [--workspace <dir> | --choose-workspace] [--tools <groups>]` runs the MCP server (`@apollo-run/mcp`) on stdio: what a coding
agent starts. `apollo-run mcp install --client <claude-code|codex|cursor|vscode|windsurf|gemini>
[--scope user|project] [--tools <groups>] [--dry-run] [--with-skills]` adds it to that agent's MCP config (user scope
by default: the entry holds this machine's absolute node and checkout paths), keeping every other
entry and backing the file up to `~/.apollo/backups/`; `apollo-run mcp uninstall` removes it again.
`--tools` names the tool groups the server exposes, comma-separated or repeated: `tests`, `device`,
`debug`, or `all` (the default); `install` writes it into the entry. An unknown group, or `debug`
without `device`, is a usage error that lists the groups.
This workspace package is not published (the npm package `apollo-run` bundles it), and the
`@apollo-run` npm scope is not ours: never install `@apollo-run/*` from the registry. Run `apollo-run mcp install --help` for the config files; packages/mcp/README.md ("Install") has the
details. Exit codes: 0 done, 1 refused or failed (nothing written unless it says otherwise), 2
usage error.

## Installing the `apollo-run` command

From npm: `npm install -g apollo-run` (the `apollo-run` command), or `npx apollo-run`. In a
checkout:

The build (`npm run build`) marks `dist/bin.js` executable. npm links the `apollo-run` bin at install
time, and skips it while `dist/bin.js` does not exist yet: after a fresh `npm ci && npm run build`,
run `node packages/cli/dist/bin.js`, or run `npm ci` again to link the bin, after which
`npm exec --no -- apollo-run` works (`--no` keeps npm from installing the published `apollo-run` package
from the registry when the bin is not linked).
