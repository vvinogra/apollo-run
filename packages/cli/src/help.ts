/**
 * Every help page of the CLI: `apollo-run --help` (short), one page per command and subcommand
 * (`apollo-run <command> --help`, `apollo-run help <command>`), and the longer topics
 * (`apollo-run help <topic>`). Plain strings with no imports, so showing help loads nothing else;
 * the lists copied from other packages (the `--allow` names, the MCP clients, the limits) are
 * checked against their source in help.test.ts.
 */

export const DOCS_URL = 'https://github.com/vvinogra/apollo-run/blob/main/docs/how-it-works.md';
export const ISSUES_URL = 'https://github.com/vvinogra/apollo-run/issues';

/** The `--allow` names only the MCP server's host mode reads: a run gets nothing from them (null in ALLOW_NAMES). */
export const HOST_ONLY_ALLOW_NAMES = ['other-apps', 'network-faults', 'ios-network-capture'] as const;

/** `--allow`'s names, in ALLOW_NAMES order (@apollo-run/runner). */
export const ALLOW_NAMES_HELP = ['clear-state', 'device-settings', 'biometrics', 'deep-links', 'set-permissions', 'leave-app', 'other-apps', 'network-faults', 'ios-network-capture'] as const;
/** `mcp install --client`'s values, in CLIENT_IDS order (@apollo-run/mcp). */
export const MCP_CLIENTS_HELP = 'claude-code, codex, cursor, vscode, windsurf, gemini';

/** `items` joined with ", ", broken into lines of at most `width` columns; every line but the first starts with `indent`. */
function wrapList(items: readonly string[], indent: string, width = 100): string {
  const lines: string[] = [];
  let line = '';
  items.forEach((item, i) => {
    const word = i < items.length - 1 ? `${item},` : item;
    if (line && indent.length + line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  });
  lines.push(line);
  return lines.join(`\n${indent}`);
}

/** `text` broken at spaces into lines of at most `width` columns; every line but the first starts with `indent`. */
function wrapText(text: string, indent: string, width = 100): string {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && indent.length + line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  lines.push(line);
  return lines.join(`\n${indent}`);
}

export const MACHINE_DOCS_URL = 'https://github.com/vvinogra/apollo-run/blob/main/docs/machine-readable-output.md';

/**
 * The error codes: code, exit code (null: a warning, which never changes the exit code), whether
 * it is retryable, and the meaning. A copy of ERROR_CODES (@apollo-run/runner/error-codes), which
 * this page cannot import; help.test.ts holds the two equal.
 */
export const ERROR_CODES_HELP: readonly (readonly [code: string, exitCode: number | null, retryable: boolean, meaning: string])[] = [
  ['usage_error', 2, false, 'A command, flag or flag value the CLI does not take.'],
  ['internal_error', 2, false, 'An unexpected error: a bug in apollo-run.'],
  ['workspace_not_found', 2, false, 'No apollo workspace at or above the current directory.'],
  ['workspace_invalid', 2, false, 'The workspace config (apollo.config.yaml) does not load.'],
  ['env_not_found', 2, false, 'The env that --env names does not exist, or there are several and none was named.'],
  ['env_invalid', 2, false, 'The env file does not load.'],
  ['secret_not_set', 2, false, 'A selected test uses a secret whose environment variable is not set.'],
  ['suite_invalid', 2, false, 'The suite that --suite names does not exist or does not load.'],
  ['test_not_found', 2, false, 'A path names no test file.'],
  ['test_selection_invalid', 2, false, 'A path that cannot name a test: outside the tests dir, not a YAML file, or a glob that does not parse.'],
  ['no_test_matched', 2, false, 'The selection leaves no test to run: the paths, the suite, the tag filters, the platform or --last-failed.'],
  ['test_invalid', 2, false, 'A selected test file, or a flow it uses, does not compile.'],
  ['models_config_invalid', 2, false, 'The models config does not load.'],
  ['model_not_configured', 2, false, 'No model is set for the planner.'],
  ['user_config_invalid', 2, false, 'The limits: or allow: section of the user-level config is invalid.'],
  ['network_capture_unavailable', 2, false, '--capture-network cannot work: mitmdump is missing or too old, or the run is for iOS.'],
  ['settings_invalid', 2, false, 'A setting of the run is invalid: the shards, a cost, time or action limit.'],
  ['no_previous_run', 2, false, '--last-failed found no usable summary.json in the artifacts dir.'],
  ['doctor_failed', 2, false, 'The checks of "apollo-run doctor" could not run.'],
  ['no_usable_device', 3, false, 'No usable device is connected for the selected tests.'],
  ['device_listing_failed', 3, false, 'The devices could not be listed (adb, simctl or devicectl failed).'],
  ['device_unavailable', 3, true, 'A retry of a test could not lease a device: it dropped or is busy.'],
  ['device_setup_failed', 3, false, 'A leased device could not be prepared for a retry: the app build did not install.'],
  ['app_file_invalid', 3, false, 'A dry run found an app build it cannot install: the file is missing, is not a build, or is another app.'],
  ['device_release_failed', 3, true, 'A device could not be released or reset after a test.'],
  ['device_quarantined', null, true, 'A warning: a device was set aside after its reset failed, and the run went on with the others.'],
  ['artifacts_write_failed', 3, false, 'A test\'s events or artifacts could not be written.'],
  ['reports_write_failed', 3, false, 'The reports (junit.xml, summary.md, summary.json) could not be written.'],
  ['network_capture_incomplete', 3, true, 'A test\'s network capture is incomplete or missing; the test\'s own result stands.'],
  ['retry_incomplete', 3, true, 'A retry of a failed test ended in an error, not a verdict, so the failed result stands. Exit 4 when the retry was stopped with the run.'],
  ['push_not_delivered', null, false, 'A warning: a push step without android_action passed on Android, but only the shell posted a notification; the app never received the push.'],
  ['load_warning', null, false, 'A warning: a test file loaded, but a step of it does less than it reads like, such as a flow call that checks nothing on a platform, or the run\'s platform refuses it.'],
  ['teardown_failed', null, false, 'A warning: a test\'s teardown did not pass; the test\'s own result stands.'],
  ['cancelled_by_signal', 4, true, 'The run was cancelled (Ctrl-C, SIGTERM, SIGHUP, or the reader of its output left) before it finished.'],
  ['cost_limit_reached', 4, false, 'The run reached its cost limit before it finished.'],
];

/** The table of `apollo-run help json`: one code per row, its meaning wrapped beside it. */
function errorCodesTable(): string {
  const width = Math.max(...ERROR_CODES_HELP.map(([code]) => code.length));
  const line = (code: string, exit: string, retry: string, meaning: string): string => {
    const head = `  ${code.padEnd(width)}  ${exit.padEnd(4)}  ${retry.padEnd(5)}  `;
    return `${head}${wrapText(meaning, ' '.repeat(head.length))}`;
  };
  return [
    line('CODE', 'EXIT', 'RETRY', 'MEANING'),
    ...ERROR_CODES_HELP.map(([code, exitCode, retryable, meaning]) => line(code, exitCode === null ? '-' : String(exitCode), retryable ? 'yes' : 'no', meaning)),
  ].join('\n');
}

/** The public environment variables (docs/how-it-works.md, "The CLI"). */
export const ENVIRONMENT_HELP = `Environment:
  APOLLO_MODEL                     The default model, as provider/model, over the models config;
                                   APOLLO_MODEL_<ROLE> sets one role's (PLANNER, GROUNDER, VERIFIER,
                                   SUMMARIZER)
  APOLLO_SPEED                     fast or default, over the models config's speed
  APOLLO_BATCH_ACTIONS             Experimental: most actions per planner turn (1 to 4), over the
                                   models config's batch_actions
  APOLLO_LLM_TIMEOUT_MS            The default timeout of one model request, in milliseconds
  APOLLO_READINESS_TIMEOUT_MS      How long the driver on the device has to get ready, in
                                   milliseconds (60000; on a real iPhone or iPad 120000). An
                                   iOS simulator's time to launch it is not counted
  APOLLO_TRUSTED_CREDENTIAL_ENVS   Env var names the workspace config may name as credentials
                                   (comma-separated)
  APOLLO_ANDROID_DRIVER_APK, APOLLO_ANDROID_TEST_APK, APOLLO_ANDROID_DRIVER_SHA256,
  APOLLO_ANDROID_TEST_SHA256       Your own Android driver build and its checksums
  APOLLO_IOS_RUNNER_APP, APOLLO_IOS_RUNNER_SHA256
                                   Your own iOS simulator runner build and its checksum
  APOLLO_IOS_DEVICE_XCTESTRUN, APOLLO_IOS_TEAM_ID
                                   The signed runner for real iPhones and iPads, and its team
  APOLLO_ALLOW_UNVERIFIED_HELPERS  Set to 1 to install a local driver build that has no pinned
                                   checksum (a mismatching checksum always fails)
  APOLLO_DEBUG                     Set to 1 for what --debug gives, on any command: diagnostic lines
                                   on stderr, and the stack trace of an unexpected error
  ANTHROPIC_API_KEY, OPENAI_API_KEY, ...
                                   Your model provider's key: the provider's usual variable, or
                                   the one the models config names (api_key_env)
  XDG_CONFIG_HOME                  The user config is $XDG_CONFIG_HOME/apollo/config.yaml
                                   (default ~/.config/apollo/config.yaml)
Any other APOLLO_* variable is internal and may change without notice.
`;

/** The same variables in a few lines, for `apollo-run --help`. */
export const ENVIRONMENT_SUMMARY = `Environment (details: apollo-run help environment):
  APOLLO_MODEL, APOLLO_MODEL_<ROLE>       The default model, or one role's, as provider/model
  APOLLO_SPEED                            fast for quicker model calls (default: default)
  APOLLO_LLM_TIMEOUT_MS                   The timeout of one model request, in milliseconds
  APOLLO_TRUSTED_CREDENTIAL_ENVS          Key variables the workspace config may name
  APOLLO_ANDROID_DRIVER_APK, APOLLO_ANDROID_TEST_APK, APOLLO_IOS_RUNNER_APP,
  APOLLO_IOS_DEVICE_XCTESTRUN, APOLLO_IOS_TEAM_ID, APOLLO_ALLOW_UNVERIFIED_HELPERS
                                          Your own driver builds (and their *_SHA256 checksums)
  APOLLO_DEBUG                            Set to 1 for debug lines on stderr (as --debug)
  ANTHROPIC_API_KEY, OPENAI_API_KEY, ...  Your model provider's key
  XDG_CONFIG_HOME                         Where the user config is (default ~/.config)
`;

/** `apollo-run run`'s exit codes. */
export const EXIT_CODES_HELP = `Exit codes:
  0    every test passed
  1    a test failed
  2    usage or config error (a bad flag, test, env, suite or models file, or no test matched)
  3    a test errored (no device; a device, driver or install failed; a refused action)
  4    stopped (the run cost limit, or Ctrl-C)
  130  interrupted (a second Ctrl-C)
When several apply, the first of 2, 4, 3, 1 wins. summary.json and the result of --json carry the
same as "outcome" and "exitCode"; the exit code is not printed as text. A run that stops on a
config error (2) never starts: it writes no reports.
`;

/** Help topics: longer explanations that are not one command's options. */
export const HELP_TOPICS = {
  cache: {
    summary: 'The replay cache (--cache)',
    text: `Replay cache (apollo-run run --cache replay|update|off)

By default the steps of passing tests are recorded in .apollo/cache, and later runs replay them
with no model call (a step that asks to check something is still looked at once). The cache is read only when the env file names the app build under test
(app_file.android / app_file.ios), whose sha256 pins every entry to that build; otherwise it is
only written.

  --cache replay   The default: replay what is cached, run the rest live
  --cache update   Run every step live and rewrite the cache of passing tests, dropping entries
                   past their last step
  --cache off      Do not read or write the cache

A cached target that is gone or renamed makes that step run live from the current screen; when it
passes, only that step's entry is rewritten. Editing a step's text invalidates that step and the
steps after it. Replayed steps keep the default action policy: a cached action that needs an
opt-in (apollo-run help allow) runs live.
`,
  },
  install: {
    summary: 'How the app under test is installed (app_file, --no-install)',
    text: `App install (app_file in the env file; apollo-run run --no-install)

When the env file names the build for a platform (app_file.<platform>) and the device's driver can
install apps (Android emulators and devices, iOS simulators and devices), apollo-run installs it
once on each device the run leases (every role's device in a multi-device test), before that
device's first test. It refuses a build that does not fit the device, or whose app id is not
app.<platform> when the env file sets app.<platform>.

"Once" assumes nothing else reinstalls or removes the app on the device during the run: another
apollo-run run on this host sharing the device, another job or a person breaks it, and apollo-run
does not check again. A failed install makes the tests leased on that device infrastructure errors
(exit 3), with one warning; the device stays in the pool, so a later test that leases it fails
right after the driver starts, without a second install, while other devices go on. A driver that
cannot install expects the app installed already.

--no-install skips the install: the app is already on the devices.
`,
  },
  allow: {
    summary: 'What the agent may not do by default, and how to allow it (--allow)',
    text: `Agent opt-ins (apollo-run run --allow <list>; allow: in the user config)

By default the agent may not clear the app's data (launch_app with clearState: clear-state),
change device-wide settings (rotate, location, appearance, locale, network: device-settings),
answer fingerprint or Face ID prompts (biometrics), open deep links (deep-links) or set permissions
itself (set-permissions). leave-app, other-apps, network-faults and ios-network-capture are for the
MCP server's host mode only.

A test may leave the app without an opt-in: tap Allow on a permission dialog, open Settings, go to
the home screen. stay_in_app: true in a test's file keeps that test inside the app.

--allow grants them for the run (comma-separated, repeat to add), and so does an allow: list in
the user-level config ($XDG_CONFIG_HOME/apollo/config.yaml, default ~/.config/apollo/config.yaml);
the two are merged. That list is also what the MCP server's runs and host mode get.

The workspace apollo.config.yaml arrives through pull requests and cannot grant them: an allow:
there, or in a user-level config inside the workspace, is ignored with a warning. Replayed steps
keep the default policy: a cached action that needs an opt-in runs live.

Names:
  ${wrapList(ALLOW_NAMES_HELP, '  ')}
`,
  },
  reset: {
    summary: 'When a device is reset between tests, and what a failed reset does',
    text: `Device reset

A test that stopped part-way or may have left a driver call running (a timeout, a cancel, a cost
or action limit, any error, a teardown that stopped part-way) resets its device when it gives it
back: the driver stops, the apps the test launched are force-stopped and the device goes to its
home screen. A pass or a failed verdict (an assertion's or the agent's) leaves the device as it is.
A retry starts only after that reset.

A device whose reset fails (or whose driver did not stop) is quarantined: one warning names it,
also in summary.json and junit.xml, and the run does not lease it again; a test left with no device
to run on is "not run: no device" (exit 3), naming why the reset failed. A cleanup error alone is a
warning; the device stays in use.
`,
  },
  video: {
    summary: 'Screen recording (--record-video)',
    text: `Video (apollo-run run --record-video)

Each attempt's screen is recorded from before its first step to after its teardown, as video.mp4
(video-<role>.mp4 per role of a multi-device test) next to its events.jsonl, and the report viewer
(apollo-run report) plays it in step with the steps.

Android records with scrcpy (install it), iOS simulators with simctl; real iOS devices cannot
record. A device that cannot record, or a recorder that fails, is a warning: the test runs and is
judged the same.

A test that uses secrets is not recorded (a warning), and like screenshots a video is left out
once any line of the attempt shows a secret; remembered values do not stop it. A recording is
written as a dot-file and renamed to video.mp4 only once kept.
`,
  },
  signals: {
    summary: 'What Ctrl-C and SIGTERM do to a run',
    text: `Ctrl-C and SIGTERM (apollo-run run)

The first one cancels the run. The devices stop at once (their drivers and recorders), so the step
in progress is cut short; the reports are still written and the run exits 4. A driver that died is
replaced where a setting it changed needs it, while the rest is released.

A second one, or one while the devices are released at the end of the run, exits 130 without
waiting for the run, once the device pool has released its devices (at most 2 seconds). No driver
is replaced then, and one that hangs is waited for at most 1 second. A runner, screen recorder or
log stream still running is killed before the exit.

SIGHUP, as when the terminal closes, does what the first one does. It can arrive more than once,
so a repeat changes nothing.
`,
  },
  'exit-codes': {
    summary: "apollo-run run's exit codes",
    text: `${EXIT_CODES_HELP}
A test that passes on a retry is flaky and counts as passed; --strict counts it as failed. A
skipped test does not change the exit code, unless --fail-on-no-device is given and it was skipped
for lack of a connected device (exit 3). A run whose every test was skipped for lack of a
connected device exits 3, and a run where --platform or --device leaves no test to run exits 2.

Why a command failed outside a test has a code of its own, each with its exit code: apollo-run
help json lists them.
`,
  },
  json: {
    summary: 'Machine-readable output (--json) and the error codes',
    text: `Machine-readable output (--json on run, list, devices and doctor)

With --json, stdout is exactly one JSON document, written when the command ends, and nothing else.
What a person reads (progress lines, warnings, errors, next steps) goes to stderr, and the exit
code is what it is without --json.

  run --json             The run's result: outcome, exitCode, totals, cost, the tests that did not
                         pass, the problems, the report paths and what to do next
  run --dry-run --json   The plan: the tests a run would start and skip, the env, the models, the
                         limits, and whether each test has a usable device now
  list --json            The tests and suites
  devices --json         The devices
  doctor --json          The checks
  summary.json           Every test of a run, in the artifacts dir (written without --json too)

Each document has a schemaVersion: a change that only adds keeps it, a change that breaks a reader
increases it. The JSON Schemas of the result, the plan, the error document and summary.json are in
the package's schemas/ directory (packages/runner/schemas in the repository).

When a command cannot print its own document (a usage error, no workspace, devices that cannot be
listed, an unexpected error), it prints the error document, the only one with an "error" key:

  { "schemaVersion": 1, "exitCode": 2,
    "error": { "code": "usage_error", "message": "...", "hint": "...", "retryable": false } }

A run that got as far as a result lists its problems there instead, each with the same four
fields. "message" and "hint" are for a person and may be reworded; "code" is stable. "retryable"
is true only when running the same command again, with nothing changed, can succeed.

Error codes:
${errorCodesTable()}

A warning has no exit code (-): the run went on. New codes may be added; a code is never renamed
or removed, and its exit code and "retryable" never change, without a breaking release.

Docs: ${MACHINE_DOCS_URL}
`,
  },
  environment: {
    summary: 'The environment variables apollo-run reads',
    text: ENVIRONMENT_HELP,
  },
} as const satisfies Record<string, { summary: string; text: string }>;

export type HelpTopic = keyof typeof HELP_TOPICS;
export const HELP_TOPIC_NAMES = Object.keys(HELP_TOPICS) as HelpTopic[];

/** The commands `apollo-run` takes, in the order the help lists them. */
export const COMMANDS = ['init', 'doctor', 'run', 'list', 'devices', 'report', 'mcp', 'help', 'version'] as const;
export type Command = (typeof COMMANDS)[number];
export const MCP_SUBCOMMANDS = ['serve', 'install', 'uninstall'] as const;

export const USAGE = `apollo-run tests Android and iOS apps: plain-language tests that an AI agent runs on real devices.

Usage: apollo-run <command> [options]

Commands:
  init             Start a workspace here: an env file for your app and a first smoke test
  doctor           Check this machine (tools, devices, models, keys) and say how to fix each problem
  run [paths...]   Run tests on a connected emulator, simulator or device
  list [paths...]  List the tests and suites without running them
  devices          List the devices this machine can test on
  report [dir]     Open a run's reports in the local viewer
  mcp serve        Serve the MCP server on stdio (what a coding agent starts)
  mcp install      Add the MCP server to a coding agent's config (mcp uninstall removes it)
  help [name]      Show help for a command or a topic

Options:
  -h, --help       Show this help; after a command, that command's help
  -V, --version    Print the version
  --debug          With any command: diagnostic lines on stderr (what was loaded, what was run)

Examples:
  apollo-run init --model anthropic/claude-sonnet-5-5   Set this project up
  apollo-run doctor                                     Check what a run needs
  apollo-run run --tag smoke --platform android         Run the smoke tests on Android

More help:
  apollo-run <command> --help   A command's options and examples (or: apollo-run help <command>)
  apollo-run help <topic>       ${wrapList(HELP_TOPIC_NAMES, ' '.repeat(32))}

${ENVIRONMENT_SUMMARY}
Docs:   ${DOCS_URL}
Issues: ${ISSUES_URL}
`;

export const RUN_USAGE = `Usage: apollo-run run [paths...] [options]

Run tests on a connected emulator, simulator or device, and write junit.xml, summary.md,
summary.json and each test's events and screenshots to the artifacts dir. Paths are test files,
directories or globs under the tests dir; with none, every test runs.

While the tests run, stderr gets one line when a test starts, is retried and finishes
([3/12] auth/login: passed in 42s, $0.01 on emulator-5554 (android)), and summary.json is rewritten
after every test ("state": "running" until the run ends). junit.xml and summary.md are written at
the end. After a run that did not pass, stderr ends with where the summary is, how to open the
report and how to rerun what did not pass. An error is "apollo-run run: <what went wrong>" with
what to do on the next line.

Which tests:
  --suite <name|file>      Run a suite: a name in the suites dir (smoke: .apollo/suites/smoke.yaml), or a
                           suite file path relative to the current directory (with a / or .yaml/.yml:
                           smoke.yaml is ./smoke.yaml); paths, --tag and --exclude-tag narrow it
  --tag <list>             Only tests with one of these tags, comma-separated (repeat to add)
  --exclude-tag <list>     Leave out tests with any of these tags, comma-separated (repeat to add);
                           wins over --tag
  --last-failed            Only the tests that did not pass in the previous run, read from summary.json
                           in the artifacts dir: failed or errored, never finished or never started,
                           skipped for lack of a connected device, and with --strict the flaky ones.
                           A test that ran and did not pass is not skipped for a missing device: it is
                           an error. Params rows are found by their values. Paths, --suite, --tag and
                           --exclude-tag narrow it. The rerun writes new reports,
                           so the next --last-failed reruns what still does not pass,
                           what a narrowed rerun left out included
  --env <name>             Env name or file (default: dev, or the only env)

Which devices:
  --platform android|ios   Only use devices of this platform; tests for the other one are skipped
  --device <id>            Use only this device (repeat to allow several: shards and multi-device tests
                           lease among them); without --platform, the run is planned for their platform
                           when they share one. "apollo-run devices" lists the ids
  --shards <n>             Run up to n tests at once, each on its own device, 1 to 32 (default 1);
                           one merged report
  --no-install             Do not install app_file on the leased devices (the app is already installed)

The agent:
  --profile flash|pro      Agent profile (default flash); pro validates each action and has an
                           independent verifier judge the result
  --models <file>          Models config (trusted unless inside the workspace or its git checkout)
  --cache replay|update|off  Replay cache mode (default replay). update: run every step live and
                           rewrite the cache of passing tests, dropping entries past their last step.
                           off: do not read or write the cache (.apollo/cache)
  --allow <list>           Let the agent do what it may not by default, comma-separated (repeat to add):
                           ${wrapList(ALLOW_NAMES_HELP, ' '.repeat(27))}.
                           In a run, leave-app, ${HOST_ONLY_ALLOW_NAMES.join(', ')}
                           change nothing: only the MCP server's host mode reads them

Limits and retries:
  --retries <n>            Retry a failed test up to n times, at most 10 (overrides each test's
                           retries; 0 disables)
  --strict                 Flaky tests count as failed
  --verify-expected        With --profile flash, have the verifier model judge expected_state text
                           too, as pro does (one more model call for each test that has it)
  --fail-on-no-device      Exit 3 when a test was skipped for lack of a connected device (the other
                           tests still run; a --platform skip never counts)
  --timeout-s <s>          Cap on each test's time limit
  --max-actions <n>        Cap on each test's actions (tapping a field and typing into it is one)
  --max-cost-usd <usd>     Cap on each test's cost
  --max-run-cost-usd <usd> Cost limit for the whole run (default 20); reaching it stops the run (exit 4)
  A limit in the user config's limits: section (max_cost_usd, timeout_s, max_actions,
  max_run_cost_usd) applies to every run: a flag only lowers it

Output:
  --artifacts <dir>        Reports and per-test artifacts (default ./artifacts)
  --record-video           Record each device's screen per test attempt, for the report viewer
  --capture-network        Record each test's plain HTTP traffic (Android) into a redacted
                           network.har in its artifacts. HTTPS passes through undecrypted and is not
                           recorded, and an app that ignores the system proxy (Flutter) is not seen.
                           Needs mitmdump 10.1 or newer (pipx install mitmproxy)
  --json                   Print one JSON document on stdout when the run ends, and nothing else
                           there: the outcome, the exit code, the totals, the tests that did not pass,
                           the problems with their codes, the report paths and what to do next.
                           Everything a person reads goes to stderr. When there is no run to report
                           (a mistyped flag), the document is {"error": {...}}: apollo-run help json
  --dry-run                Print what the run would do, and do none of it: the tests selected and
                           skipped, the env, the model of each role, the limits, the devices, and
                           whether each test has a usable device now. No device is leased, nothing is
                           installed, no model is called and no file is written. Exits 0, or with the
                           code and the errors the run would stop on before its first test (2 or 3),
                           or 3 for an app build it cannot install or an artifacts dir it cannot
                           write. With --json, the plan is one JSON document
  -q, --quiet              No progress lines, no informational lines (models:, allow:, skipped ...) and
                           no next steps; warnings, errors, the totals and the report paths stay
  --debug                  Diagnostic lines on stderr, each starting with "debug:" and the elapsed time:
                           what was loaded and from where, the model of each role, devices and leases,
                           each step, model call, retry and report write. Never a prompt, a screenshot
                           or a secret. Wins over --quiet; APOLLO_DEBUG=1 does the same
  -h, --help               Show this help

Examples:
  apollo-run run                                     Every test, with the default env (dev)
  apollo-run run auth/login.yaml --env staging       One test, against another env
  apollo-run run --suite smoke --platform android    A suite, on Android devices only
  apollo-run run --tag checkout --exclude-tag slow --shards 2 --retries 1
                                                     By tag, two tests at a time, one retry each
  apollo-run run --last-failed --profile pro --record-video
                                                     What did not pass last time, carefully, with video
  apollo-run run --device emulator-5554 --cache update --allow deep-links
                                                     On one device, re-recording the replay cache
  apollo-run run --suite smoke --dry-run             What would run and on which devices; runs nothing
  apollo-run run --tag smoke --quiet --json          For a program: one JSON document on stdout

${ENVIRONMENT_HELP}
${EXIT_CODES_HELP}
More: apollo-run help <topic>
      (${wrapList(HELP_TOPIC_NAMES, ' '.repeat(7))})
Docs: ${DOCS_URL}
`;

export const INIT_USAGE = `Usage: apollo-run init [--android <app id>] [--ios <bundle id>] [--model <provider/model>] [--debug]

Start an apollo workspace in the current directory:

  .apollo/env/dev.yaml               the app under test (app ids per platform), variables, secrets
  .apollo/tests/smoke/app-opens.yaml a first test: the app opens to its first screen

  --android <app id>        The Android application id (e.g. com.example.app); default: found in the project
  --ios <bundle id>         The iOS bundle id; default: found in the project
  --model <provider/model>  Also write the user-level models config ($XDG_CONFIG_HOME/apollo/config.yaml,
                            default ~/.config/apollo/config.yaml) with this default model, when that
                            file does not exist yet (e.g. anthropic/claude-sonnet-5-5)
  --debug                   Diagnostic lines on stderr: the workspace, the app ids found and where, each
                            file written or kept (also: APOLLO_DEBUG=1)
  -h, --help                Show this help

Run it in your app's repository: init reads the Android applicationId from the app module's Gradle
file and the iOS bundle id from the Xcode project, in native, Flutter (android/app, ios/Runner.xcodeproj)
and React Native (android/app, ios/<Name>.xcodeproj) layouts. When it finds several (flavors, build
types, targets), it asks which one to test, or uses the first and lists the others when there is no
terminal to ask on. --android and --ios override what it finds. With no id found or given, the env
file gets the placeholder com.example.app: replace it with your app's id.

Files that exist already are kept, never overwritten.

Examples:
  apollo-run init                                        Find the app ids in this project
  apollo-run init --model anthropic/claude-sonnet-5-5    Also save the default model
  apollo-run init --android com.acme.shop --ios com.acme.Shop
                                                         Name the app ids yourself

Exit codes: 0 done, 1 a file could not be written, 2 usage error or a directory init refuses
(your home directory, or one inside another workspace).
`;

export const DOCTOR_USAGE = `Usage: apollo-run doctor [--platform android|ios] [--json] [--debug]

Check what running tests on this machine needs, and say how to fix each problem: Node.js, the
workspace and its env files, the models config and provider keys (variable names only), the user
config's limits: and allow:, adb, the Android SDK and devices, the driver builds, scrcpy, Xcode,
iOS simulators and devices, and mitmdump. Nothing is changed: every check is a version or list call.

  --platform android|ios  Only the checks for this platform, plus the common ones
  --json                  Print the report as one JSON document on stdout; when the checks cannot
                          run, {"error": {...}} with a stable code (apollo-run help json)
  --debug                 Diagnostic lines on stderr: the workspace and models config that were loaded,
                          and every host command the checks ran, with its exit code and time (also:
                          APOLLO_DEBUG=1)
  -h, --help              Show this help

Examples:
  apollo-run doctor                       Every check
  apollo-run doctor --platform android    Leave out the iOS checks
  apollo-run doctor --json                The report as JSON, for a script or a coding agent

Exit codes: 0 no check failed (warnings allowed), 1 a check failed, 2 usage error or the checks could not run.
`;

export const LIST_USAGE = `Usage: apollo-run list [paths...] [--suite <name|file>] [--tag <list>] [--exclude-tag <list>]
       [--platform android|ios] [--env <name|file>] [--json] [--debug]

List the workspace's tests as "apollo-run run" would compile them: id, file, tags, platforms and
device roles, plus the suites with their names and descriptions. Paths, --suite, --tag,
--exclude-tag and --platform select as they do for run, so this shows what that run would run.
Runs nothing, takes no device or model, and reads no secret.

A test file that does not compile is listed with its error, and so are two files with one test id.
With no paths, --suite, --tag, --exclude-tag or --platform, every suite, flow and env file is
checked too. In a folder that holds more than one kind of file (the workspace root, or one folder
for two of tests, flows, env and suites), only a file with a tests: key is a suite and env files
are not checked on their own. Flows are checked there only when the folder is shared just with
suites or env files, and only the files with a steps: key.

  --suite <name|file>     Only what a run of this suite runs: a name in the suites dir, or a suite
                          file path relative to the current directory; paths and tags narrow it
  --tag <list>            Only tests with one of these tags, comma-separated (repeat to add)
  --exclude-tag <list>    Leave out tests with any of these tags, comma-separated (repeat to add);
                          wins over --tag
  --platform android|ios  Only tests that can run on this platform
  --env <name|file>       Env name, or an env file path relative to the current directory, the
                          tests are compiled with (default: dev, or the only env)
  --json                  Print the listing as one JSON document on stdout; when there is none
                          to print (no workspace), {"error": {...}} with a stable code (apollo-run
                          help json)
  --debug                 Diagnostic lines on stderr: the workspace that was found and what was read
                          from it (also: APOLLO_DEBUG=1)
  -h, --help              Show this help

Examples:
  apollo-run list                                     Every test and suite, with file checks
  apollo-run list auth --tag smoke                    The smoke tests under auth/
  apollo-run list --suite smoke --exclude-tag slow    What that run would run
  apollo-run list --platform ios --json               What can run on iOS, as JSON

Exit codes: 0 listed; 2 usage error, no workspace, a suite or selection that cannot be used, or a
file with a problem.
`;

export const DEVICES_USAGE = `Usage: apollo-run devices [--platform android|ios] [--json] [--debug]

List the Android devices and emulators (adb) and the iOS simulators and devices this machine can
test on, with their state. Pass a ready device's id to "apollo-run run --device".

  --platform android|ios  Only devices of this platform (the other platform's tools are not called)
  --json                  Print the devices as one JSON document on stdout; when they cannot be
                          listed, {"error": {...}} with a stable code (apollo-run help json)
  --debug                 Diagnostic lines on stderr: each adb command of the listing with its exit
                          code and time, and the iOS tools it calls (also: APOLLO_DEBUG=1)
  -h, --help              Show this help

Examples:
  apollo-run devices                             Every device, as a table
  apollo-run devices --platform android --json   The Android ones, as JSON

Exit codes: 0 listed, 2 usage error, 3 the devices could not be listed.
`;

export const REPORT_USAGE = `Usage: apollo-run report [dir] [--port <n>] [--debug]

Open a run's reports in the local report viewer: steps, screenshots, verdicts, cost, video.

  dir           The artifacts dir of a run (default ./artifacts, what "apollo-run run" writes)
  --port <n>    Serve on this port, 1 to 65535 (default: a free one)
  --debug       Diagnostic lines on stderr: the directory and the port served (also: APOLLO_DEBUG=1)
  -h, --help    Show this help

The viewer listens on 127.0.0.1 only and needs the token in the printed URL. Ctrl-C stops it.

Examples:
  apollo-run report                        The last run in ./artifacts
  apollo-run report ci-artifacts/run-42    A run downloaded from CI
  apollo-run report --port 8080            On a port you choose

Exit codes: 0 stopped with Ctrl-C, 2 usage error, no such dir, or the viewer could not start.
`;

/** `--tools`' values, in TOOL_GROUPS order (@apollo-run/mcp), then `all`. */
export const MCP_TOOL_GROUPS_HELP = 'tests, device, debug';

/** The options of `mcp install` (with `--tools`) and `mcp uninstall` (without). */
const mcpInstallOptions = (install: boolean): string => `  --client <client>     ${MCP_CLIENTS_HELP} (required)
  --scope user|project  user (default; a file in your home) or project (a file in the current
                        directory: it gets this machine's absolute paths, so do not commit it);
                        Windsurf: user only
${
  install
    ? `  --tools <groups>      Have the server expose only these tool groups: a comma-separated list
                        (repeatable) of ${MCP_TOOL_GROUPS_HELP}; default all. Written into
                        the entry; install again with another list to change it
`
    : ''
}  --dry-run             Show what would change, write nothing
  --with-skills         Also copy the apollo skills to the client's skills folder (Claude Code)
  --debug               Diagnostic lines on stderr: the client, the scope and each file touched
                        (also: APOLLO_DEBUG=1)
  -h, --help            Show this help
`;

const MCP_TOOL_GROUPS = `Tool groups (--tools):
  tests   List and run YAML tests, follow a run, read its trace (6 tools)
  device  Drive a device yourself: observe, act, wait, install a build, save the session as a
          test (9 tools)
  debug   Look inside the app of a device session: logs, requests, network faults, stored data,
          performance, recordings, bug reports (7 tools; needs device)
  all     Every group (the default)
get_server_info and diagnose_setup are always exposed. A coding agent loads every exposed tool's
description: fewer groups cost it less context (docs/mcp.md, "Fewer tools").
`;

const MCP_CONFIG_FILES = `Config files (user | project):
  claude-code  ~/.claude.json ($CLAUDE_CONFIG_DIR/.claude.json) | .mcp.json, mcpServers.apollo
  codex        ~/.codex/config.toml ($CODEX_HOME) | .codex/config.toml, [mcp_servers.apollo]
  cursor       ~/.cursor/mcp.json | .cursor/mcp.json, mcpServers.apollo
  vscode       the user profile's mcp.json | .vscode/mcp.json, servers.apollo
  windsurf     ~/.codeium/windsurf/mcp_config.json, mcpServers.apollo
  gemini       ~/.gemini/settings.json | .gemini/settings.json, mcpServers.apollo
`;

const MCP_EXIT_CODES = 'Exit codes: 0 done, 1 refused or failed (nothing written unless it says otherwise), 2 usage error.\n';

export const MCP_USAGE = `Usage: apollo-run mcp <serve|install|uninstall> [options]

The MCP server lets a coding agent run your tests and drive a device.

Subcommands:
  serve [--workspace <dir>]     Serve the MCP server on stdio (what a coding agent starts)
  install --client <client>     Add the server to a coding agent's MCP config
  uninstall --client <client>   Remove it again

serve and install take --tools <groups> to expose fewer tools (${MCP_TOOL_GROUPS_HELP}; default all).

Clients: ${MCP_CLIENTS_HELP}

Examples:
  apollo-run mcp install --client claude-code --with-skills
  apollo-run mcp install --client cursor --dry-run
  apollo-run mcp install --client claude-code --tools tests
  apollo-run mcp uninstall --client claude-code

Run "apollo-run mcp <subcommand> --help" for a subcommand's options and config files. Every
subcommand takes --debug (diagnostic lines on stderr).
The @apollo-run npm scope is not ours: never install @apollo-run/* from the npm registry (the npm
package is apollo-run).
`;

export const MCP_SERVE_USAGE = `Usage: apollo-run mcp serve [--workspace <dir> | --choose-workspace] [--tools <groups>] [--debug]

Serve the apollo MCP server on stdio: what a coding agent starts, from the entry
"apollo-run mcp install" writes. It serves until the client closes the connection.

  --workspace <dir>  Look for the workspace upward from this directory (default: the current one)
  --choose-workspace The agent names the project with the set_workspace tool; for a client that
                     starts the server outside the project, as a plugin that carries it does
  --tools <groups>   Expose only these tool groups: a comma-separated list (repeatable) of
                     ${MCP_TOOL_GROUPS_HELP}; default all. The tool list stays the same until the
                     server stops
  --debug            Diagnostic lines on stderr before the server takes over: the directory the
                     workspace is looked for from, and the server start with its tool groups
                     (also: APOLLO_DEBUG=1)
  -h, --help         Show this help

${MCP_TOOL_GROUPS}
Examples:
  apollo-run mcp serve
  apollo-run mcp serve --workspace ~/code/shop-app
  apollo-run mcp serve --tools tests            Only the tools that run YAML tests
  apollo-run mcp serve --tools tests,device     Everything but the debug tools

Exit codes: 2 usage error (an unknown tool group, a --workspace that is no directory); otherwise
the server's own: 0 when the client closes the connection.
`;

export const MCP_INSTALL_USAGE = `Usage: apollo-run mcp install --client <client> [--scope user|project] [--tools <groups>]
       [--dry-run] [--with-skills] [--debug]

Add the apollo MCP server to a coding agent's MCP config, keeping every other entry; the file is
backed up to ~/.apollo/backups/ first. Running it again changes nothing. The entry runs this
install: the absolute paths of this node and of this apollo-run bin. Restart the agent afterwards.

${mcpInstallOptions(true)}
${MCP_TOOL_GROUPS}
Examples:
  apollo-run mcp install --client claude-code                 Into your user config
  apollo-run mcp install --client claude-code --with-skills   Also copy the skills
  apollo-run mcp install --client cursor --dry-run            Show the change, write nothing
  apollo-run mcp install --client vscode --scope project      Into .vscode/mcp.json here
  apollo-run mcp install --client claude-code --tools tests   Only the tools that run YAML tests
  apollo-run mcp install --client codex --tools tests,device  Everything but the debug tools

${MCP_CONFIG_FILES}
The @apollo-run npm scope is not ours: never install @apollo-run/* from the npm registry (the npm
package is apollo-run).

${MCP_EXIT_CODES}`;

export const MCP_UNINSTALL_USAGE = `Usage: apollo-run mcp uninstall --client <client> [--scope user|project] [--dry-run] [--with-skills]
       [--debug]

Remove the apollo MCP server from a coding agent's MCP config (and, with --with-skills, the
unedited apollo skills), keeping every other entry; the file is backed up to ~/.apollo/backups/
first. The entry is found by its name (apollo), whatever its --tools.

${mcpInstallOptions(false)}
Examples:
  apollo-run mcp uninstall --client claude-code
  apollo-run mcp uninstall --client claude-code --with-skills --dry-run

${MCP_CONFIG_FILES}
${MCP_EXIT_CODES}`;

const COMMAND_HELP: Record<Exclude<Command, 'mcp' | 'help' | 'version'>, string> = {
  init: INIT_USAGE,
  doctor: DOCTOR_USAGE,
  run: RUN_USAGE,
  list: LIST_USAGE,
  devices: DEVICES_USAGE,
  report: REPORT_USAGE,
};

const MCP_HELP: Record<(typeof MCP_SUBCOMMANDS)[number], string> = {
  serve: MCP_SERVE_USAGE,
  install: MCP_INSTALL_USAGE,
  uninstall: MCP_UNINSTALL_USAGE,
};

/** The first word of `args` that is not a flag: the subcommand when a command has them. */
function firstWord(args: readonly string[]): string | undefined {
  return args.find((a) => !a.startsWith('-'));
}

/**
 * The help page for `command` and what follows it on the command line: `mcp`'s subcommand page
 * when one is named, else the command's own page. Undefined for a name that is not a command.
 */
export function commandHelp(command: string, rest: readonly string[] = []): string | undefined {
  if (command === 'mcp') {
    const sub = firstWord(rest);
    return sub !== undefined && Object.hasOwn(MCP_HELP, sub) ? MCP_HELP[sub as keyof typeof MCP_HELP] : MCP_USAGE;
  }
  if (command === 'help' || command === 'version') return USAGE;
  return Object.hasOwn(COMMAND_HELP, command) ? COMMAND_HELP[command as keyof typeof COMMAND_HELP] : undefined;
}

/** The page `apollo-run help <name...>` prints: a command's, an `mcp` subcommand's or a topic's. */
export function helpPage(names: readonly string[]): string | undefined {
  const [name, ...rest] = names;
  if (name === undefined) return USAGE;
  if (name === 'mcp' && rest.length > 0 && !Object.hasOwn(MCP_HELP, rest[0]!)) return undefined;
  const page = commandHelp(name, rest);
  if (page !== undefined) return page;
  return Object.hasOwn(HELP_TOPICS, name) ? HELP_TOPICS[name as HelpTopic].text : undefined;
}
