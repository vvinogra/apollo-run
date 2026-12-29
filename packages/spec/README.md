# @apollo-run/spec

The YAML test DSL for apollo-run: schema, loader, env files and secrets, params, sub-flows,
suites, tags and platform filters. Requirements: `openspec/specs/test-dsl/spec.md`. A full
example workspace lives in [`examples/`](../../examples).

## Workspace layout

The workspace root is the nearest directory (walking up from the current one) that holds
`.apollo/` or `apollo.config.yaml`.

```
.apollo/
  tests/        test files, any depth (*.yaml, *.yml)
  flows/        reusable sub-flows: flows/<name>.yaml, flows/auth/<name>.yaml
  env/          env files: env/<name>.yaml
  suites/       suite files: suites/<name>.yaml
```

`apollo.config.yaml` may move these directories (paths are relative to the root and must stay
inside it). This package reads only the `paths:` section; `models:` belongs to the runner, and
`allow:` and `limits:` count only in the user-level config. Any other section (a `path:` typo, a
`tests:` that belongs under `paths:`) and a `limits:` here are warnings from `list`, `run` and
`doctor`, not errors.
An empty `paths:` (or an empty entry) means the defaults. When the tests directory contains the
other directories (`tests: .`), flow, env and suite files and the config file are not tests.
Symlinks are followed only when their real target stays inside the workspace, both when listing
tests and for explicitly named files.

```yaml
paths:
  tests: e2e/tests
  flows: e2e/flows
  env: e2e/env
  suites: e2e/suites
```

Folders starting with `.` and `node_modules` under the tests directory are ignored.

## Test files

```yaml
name: Log in with a valid account        # required
description: Optional free text
tags: [smoke, auth]                      # used by --tag / --exclude-tag and suites
platforms: [android, ios]                # omit for both; non-matching devices skip the test
timeout_s: 180                           # wall-clock limit for one attempt
max_cost_usd: 0.30                       # LLM budget for one attempt
max_actions: 60                          # actions for the whole test (clamped by the runner's cap; tapping a field and typing into it is one); a one-step test's step may use them all (else 25 per step)
stay_in_app: true                        # optional, default false: the agent may not leave the app (no permission dialogs, Settings or home screen; only relaunching the app, which restarts it)
max_actions_per_step: 40                 # actions one step may use (default as above; clamped by the runner's cap)
assert_timeout_s: 20                     # how long an assert: or a remember: waits (default 5, at most 600)
teardown_timeout_s: 90                   # time for the whole teardown (default 30, at most 600, and at most --timeout-s)
teardown_max_cost_usd: 0.10              # LLM budget for the whole teardown (default max_cost_usd, and at most --max-cost-usd)
retries: 1                               # extra attempts after a failure (integer 0 to 10)
params:                                  # optional: one test case per row
  - { user: ann }
setup: []                                # steps run before `steps`
steps:                                   # required, at least one
  - Tap "Sign in"                        # natural language for the agent
  - assert: { visible: "Home" }          # deterministic check, no LLM
  - flow: login                          # inline a sub-flow
    with: { email: "${secrets.email}" }
expected_state:                          # checked at the end: text for a model to judge, or assert
  - The home screen greets the user
  - assert: { not_visible: "Sign in" }
teardown: []                             # steps run after the test, pass or fail
```

Unknown fields are errors (a typo such as `retry:` fails the file instead of being ignored).
`expected_state` text is judged by the planner in the default `flash` profile, and by an
independent verifier model in `pro`.

### Assertions

| Form | Passes when |
|---|---|
| `{ visible: "text" }` | an element with this text or label is on screen |
| `{ not_visible: "text" }` | no such element is on screen |
| `{ text_equals: { target: "label", value: "text" } }` | the target element's text equals `value` |
| `{ app_in_foreground: "com.example.app" }` | that app is in the foreground |
| `{ app_in_foreground: { android: "com.example.app", ios: "com.example.App" } }` | the same, with the app id of the device's platform |
| `{ checked: "label" }` | the target checkbox, switch or radio button is on |
| `{ unchecked: "label" }` | the target checkbox, switch or radio button is off |
| `{ enabled: "label" }` | the target control is enabled |
| `{ disabled: "label" }` | the target control is disabled |

If an `assert:` fails, the test fails, whatever the model says.

### Step forms

| Step | Meaning |
| --- | --- |
| `- Tap "Sign in"` | natural language for the agent |
| `- do: Tap "Sign in"` | the same as an object, so it can take `on:` |
| `- assert: {...}` | a deterministic check (above) |
| `- device: {...}` | a deterministic device action, no model (below) |
| `- remember: { as: code, text_of: "Invite code" }` | keep the text of the one element `text_of` matches as `${memory.code}` |
| `- flow: login` (`with: {...}`) | inline a sub-flow (below) |

Every object form takes `on: <role>` in a multi-device test, and `platform: android` or
`platform: ios` to run only there (see below).

On iOS the agent's only keys are Return, Delete and Home, and it can hide the keyboard only when the keyboard has a dismiss key (an iPhone keyboard usually has
none). Write such a step around the app's own Done button or a tap outside the field.

### Platform-limited steps

```yaml
platforms: [android, ios]
steps:
  - do: Allow the notification prompt
    platform: ios
  - device: { network: offline }
    platform: android
  - assert: { visible: "Home" }
```

A step limited to the other platform is left out of the run, and of its report. `platform:` on a
`flow:` step limits every step of the flow. A step written in a test that its `platforms:` and
`devices:` can never run is a load error, and so is a `flow:` step with `platform:` that keeps no
step it can run; a step that comes from a flow is left out, since flows are shared, with a warning
when that leaves a `flow:` call doing nothing, or a flow with asserts checking nothing on one of
its platforms. Every platform a test can run on must keep at least one step of `steps`. A value that
`remember` stores in a limited step exists only on that platform, so loading fails when a step that
also runs elsewhere uses it.

### Device steps

A `device:` step runs one action on the device without the model; it takes exactly one key.
`push` and `image` are only available here: the agent never chooses them. On Android, a `push`
without `android_action` is posted by the shell, not delivered to the app, although the step passes
(with `data`, or a title or body that starts with `-`, it fails instead): `apollo-run list` and a run
warn about such a step, and the run's summary says when a push that passed reached only the shell.

```yaml
- device: { biometric: match }          # enroll | match | no_match (enroll: iOS simulators only)
- device: { network: offline }          # online | offline | {mode?, speed?, delay?} (emulator presets)
- device: { push: { title: "Sale", body: "50% off", data: { id: 7 }, android_action: com.example.PUSH } }
- device: { image: { file: fixtures/receipt.png, to: camera } }   # camera | gallery
- device: { otp: { totp: login_seed, save_as: code } }            # digits?, period?, algorithm?
- device: { otp: { email: { inbox: qa, subject: "Your code" }, save_as: code } }  # to?, pattern?, timeout_s?
```

An `otp` step stores the code as the runtime secret `${secrets.<save_as>}` for the rest of the test
attempt (see Runtime secrets). `totp` names the secret that holds the base32 seed; `email` names an
entry of the env file's `inboxes:` (below). An `image` file is relative to the folder of the file
that holds the step (a test or a flow) and must exist when the test loads. On an Android emulator
`biometric: enroll` enrolls nothing: it passes when a fingerprint is already enrolled (`match` touches
finger 1, so enroll that one). What each platform supports is in `openspec/specs/environment-actions/spec.md`.

There is no `device:` step for the locale: a step asks the model to change it, with the
`device-settings` opt-in. On iOS that succeeds while an app that is already running keeps its old
language until it is launched again, so relaunch the app in the next step.

### What loading checks

`list` and `run --dry-run` report these, so they do not wait for the step that would meet them:

- a near miss of a reference, which would be typed or matched as written: `${secret.password}`,
  `${variable.user}`, `{secrets.x}`, `$secrets.x`, `{secret.password`. A reference built around
  another (`${secrets.otp_${memory.n}}`, `$secrets.${memory.n}`) is refused too, and no name is
  suggested for its parts. `description` is not checked;
- an empty or malformed selector in an `assert:` or a `remember`'s `text_of`;
- push content no device accepts: an empty or multi-line `title` or `body`, a bad `data` key, a
  bad `android_action`;
- a step the only platform it can run on refuses: `device: {network: ...}` and an `image` with `to: camera` on iOS,
  `android_action` or a payload over 4096 bytes on iOS, `data` without `android_action` on
  Android. A test or role with both platforms, and `teardown`, still load: with `--platform`, `list` and a
  run warn about each step that platform refuses, and a run without it warns once a test has its devices
  (a run's reports list those warnings);
- an inbox a test's `otp: {email}` reads that is incomplete (a `mailpit` without `url`, say).

They also warn, and `run` lists the warnings in its reports, about what loads but likely checks
less than it says: a `flow:` call that does nothing or checks nothing on a platform (above), and a
role under `not_visible` that no control has (`packages/assertions/README.md`, "Roles"). A warning
changes neither what runs nor the exit code.

### Multi-device tests

```yaml
name: Invite a friend
devices:                     # role -> { platform? }; the first role is the default for steps without on:
  alice: { platform: android }
  bob: {}
steps:
  - Open the invite screen
  - remember: { as: code, text_of: "Invite code" }
  - on: bob
    do: Enter ${memory.code} and tap "Join"
  - on: alice
    assert: { visible: "Bob joined" }
```

Role names start with a lowercase letter and use `a-z`, `0-9`, `_` and `-`. `on:` naming an
undeclared role, or `on:` in a test without `devices:`, is an error that lists the roles. Steps of a
flow called with `on:` run on that role unless they name their own. Text entries of
`expected_state` are judged on the role of the last action step; its `assert:` entries take `on:`.
When `platforms:` lists more than one platform, every role must name its platform.

`${memory.x}` works in step text, flow `with:` values, params rows and assertion fields of any test
(one device or several), and is filled in when the step starts. A name no earlier `remember` step
stores is an error. `remember` is allowed in `setup` and `steps` only. Requirements:
`openspec/specs/multi-device/spec.md`.

### Errors name file, line and field

Every problem the loader finds is reported, not just the first:

```
tests/login.yaml:4:10: retries: Too small: expected number to be >=0
tests/login.yaml:2:1: retry: unknown field
tests/login.yaml:9:5: steps[1].assert: assert must be one of: visible, not_visible, ...
env/dev.yaml:9:13: secrets.password: environment variable APP_PASSWORD is not set; export it before running
```

They are thrown as `SpecError`, whose `issues` list has `{ file, line, column, field, message }`.

## References

| Reference | Comes from | Substituted |
|---|---|---|
| `${variables.x}` | env file `variables:` | at load time |
| `${params.x}` | the current params row, or a flow's `with:` | at load time |
| `${secrets.x}` | env file `secrets:`, or a device step's `save_as` | **never at load time**; only when typed on the device |
| `${memory.x}` | an earlier `remember` step | when the step that uses it starts |

An unknown reference is an error at its line. A params value or a `with:` value may itself
contain `${variables.x}` or `${secrets.x}`; it is substituted once, where it is written, and the
text that uses it inserts it as is (it is never scanned again). So a params row cannot use
`${params.x}`, and env `variables:` values cannot contain references at all (an error at load).
Unquoted numbers and booleans in params rows, `with:` values, flow defaults and env variables keep
their text as written: `zip: 01234` is `"01234"`, not `1234`.

An error inside a flow names the call sites that led to it:
`flows/inner.yaml:2:5: steps[0]: unknown variable ... (in flow "inner" called at flows/outer.yaml:3, flow "outer" called at tests/t.yaml:4)`.

To type or match such text as written, put a backslash before it: `\${env.HOME}`, `\$vars.user`,
`\{secrets.x}`, `\${variables.x}`. The backslash is removed, only where the text would otherwise
be substituted or refused (elsewhere it stays), in tests, flows, params rows and env variables.
Before a real `${...}` reference it counts only where a word starts (the start of the text, or after
a space, a quote or backtick, an opening bracket or `=`): in `DOMAIN\${variables.user}` or
`C:\logs\${params.file}` it is a plain backslash and the value is filled in. A
`description` is only shown, so an escape there stays as written, backslash and all.
`${secrets.x}` and `${memory.x}` are filled in while the run goes, so they cannot be written
literally. In a double-quoted YAML string the backslash is written twice (`"\\${env.HOME}"`);
single-quoted and unquoted strings take it as is.

YAML note: in a flow-style list (`[...]`) or map (`{...}`), quote values that contain `${...}`:
`steps: ["Search ${params.q}"]`. Block lists (`- Search ${params.q}`) need no quotes.

## Env files

`.apollo/env/<name>.yaml`, chosen with `--env <name>` or `--env path/to/file.yaml`. Without
`--env`: no env files means no env; otherwise `dev` if it exists, else the only file, else an
error listing the choices.

```yaml
app:
  android: com.example.app        # package name
  ios: com.example.app            # bundle id
app_file:                         # optional: the app build under test, per platform
  android: ../../build/app-debug.apk
  ios: ../../build/App.app
symbols:                          # optional: debug symbols, to map host-agent crashes to source
  android: ../../build/outputs/mapping/release/mapping.txt
  ios: ../../build/App.app.dSYM
variables:
  base_url: https://dev.example.com
secrets:
  email: ${APP_TEST_EMAIL}        # must be exactly ${ENV_VAR}
  password: ${APP_TEST_PASSWORD}
  mailpit_key: ${MAILPIT_API_KEY}
  mailosaur_key: ${MAILOSAUR_API_KEY}
inboxes:                          # optional: for device: {otp: {email: {inbox: qa}}}
  qa:
    provider: mailpit             # mailpit | mailosaur
    url: https://mailpit.example.com   # required for mailpit; written out, no ${...}
    username: apollo                   # optional, with password: for a protected Mailpit
    password: ${secrets.mailpit_key}   # credentials must be ${secrets.<name>} references
  hosted:
    provider: mailosaur
    server: abc123                     # the Mailosaur server id
    api_key: ${secrets.mailosaur_key}
```

`app_file:` names the app build under test per platform: an `.apk`, an `.ipa` or an iOS simulator
`.app` directory. A relative path is resolved from the env file's directory; an absolute path is
allowed. The runner hashes it (sha256; an `.app` directory hashes every file under it with its
path) the first time a test runs on that platform, and the hash is part of every replay-cache key,
so cached steps replay only on the build they were recorded on. Symbolic links are refused (the
path itself, or any link inside an `.app` directory), and an unreadable file only disables replay
for that platform. Without `app_file` for a platform the replay cache is written but never read
there, and steps recorded without it are not reused once it is set (the hash changes the key).

`app:` may be left out for a platform whose `app_file:` is set: `apollo-run run` and the MCP host
session read the id from the build (the APK's package name, the bundle id in the `.app` or
`.ipa`'s `Info.plist`). With both set, the install checks that the build is that app.

`symbols:` names the build's debug symbols per platform, resolved like `app_file`: Android the
R8 / ProGuard `mapping.txt`, iOS the `<App>.app.dSYM` directory. The MCP host agent's `get_app_logs` maps
crash stack traces back to the original classes, methods and lines with them (iOS through `atos`,
macOS only). Without it they are looked for next to `app_file`: `mapping.txt` in the same
directory, Gradle's `build/outputs/mapping/<variant>/mapping.txt` for an APK under
`build/outputs/apk/<variant>/`, and `<App>.app.dSYM` next to an `.app` or `.ipa`.

Each secret is read from the process environment when the env is loaded. A missing or empty
variable is an error only when a test that will run references that secret (`planRun` checks the
selected tests; `requireSecrets(env, names)` does the same by hand). The error names the env file,
line, secret, variable and the tests that need it; all missing ones are reported together.

A secret value shorter than 3 characters cannot be scrubbed from logs, so it is an error unless
the env is loaded with `allowShortSecrets: true` (then it is a warning).

### Secrets stay placeholders

Compiled tests keep `${secrets.password}` as written, so prompts, logs, reports and screenshot
metadata only ever contain the placeholder. The env's `SecretVault` holds the values:

```ts
env.vault.placeholderFor('password');   // '${secrets.password}'
const typing = env.vault.forTest(test.secrets); // scoped to the secrets this test references
typing.resolve(stepText);               // real values: call ONLY for text typed on the device
env.vault.scrub(text);                  // real values -> placeholders: prompts, logs, artifacts
env.vault.scrubDeep(object);            // the same over data: keys, Maps, Sets, Errors, Buffers
```

Always type through `forTest(test.secrets)`: the scoped vault throws on any secret the test does
not reference, so text the model produces (for example after a prompt injection on screen) cannot
make the device type `${secrets.other}`. It also fails early, naming the env variable, when a
referenced secret has no value. Scoped vaults still scrub every secret.

`scrub` matches the longest secret first (so a secret containing another is replaced whole),
leaves existing placeholder tokens intact, and also catches JSON-escaped, URL-encoded and
HTML-escaped, base64 and base64url forms of each value. Binary data (Buffers, typed arrays) is
scrubbed byte for byte, so surrounding bytes are kept. Values shorter than 3 characters are
refused unless explicitly allowed, and then never scrubbed (they collide with ordinary text). The vault never serialises its values
(`JSON.stringify` and `util.inspect` show placeholders). `resolve` throws on an unknown
placeholder instead of typing it literally.

### Runtime secrets

Values a test produces while it runs (a one-time code saved with `save_as`) are runtime secrets:

```ts
const vault = env.vault.forTest(test.secrets, { runtime: test.runtimeSecrets });
vault.resolve('${secrets.code}');  // throws: runtime secret "code" has no value yet
vault.setRuntime('code', '493817'); // only names declared in `runtime`
vault.resolve('${secrets.code}');  // '493817'
vault.scrub(log);                  // base values plus this vault's runtime values
```

Runtime names need no value when the vault is scoped, and may not reuse the name of a secret that
has one. `setRuntime` writes into an overlay owned by that scoped vault: the env vault and every
other scoped vault (other tests, other shards) never see the value, and it is gone with the scoped
vault. Scrub through the test's scoped vault, not `env.vault`, so runtime values are redacted; the
overlay keeps its own pattern cache, rebuilt on each `setRuntime`, and a replaced value stays
scrubbed. A runtime value must be at least 3 characters (`MIN_SCRUBBABLE_SECRET_LENGTH`) with no
opt-out, else `ShortSecretError`; one-time codes are 4 or more characters, so they always qualify.

**Every per-test sink must scrub with that test's scoped vault**: agent prompts, step logs,
screenshots' text, UI hierarchy dumps, network captures, JUnit output, report artifacts and error
messages. `env.vault.scrub` knows only the env file's secrets, so a one-time code that reached a
sink through it would be written in clear text.

`forTest` on a scoped vault (a nested scope) keeps the parent's scope rule. A runtime name the
child redeclares starts with a copy of the parent's value, and every runtime value the parent
holds stays scrubbed in the child; after that, `setRuntime` on one does not reach the other.

## Data-driven tests (params)

```yaml
name: Search the catalogue
params:
  - { query: shoes, expected: Running }
  - { query: jacket, expected: Jackets }
steps:
  - Type "${params.query}" and submit
  - assert: { visible: "${params.expected}" }
```

Each row becomes its own test case, reported separately, named with the row values:
`Search the catalogue [query=shoes, expected=Running]`, with id `<file-id>[0]`. If the `name`
itself uses `${params.x}`, the substituted name is used instead of the suffix; rows whose names
still collide get the values that differ (`Login u1 [zip=2]`), and identical rows get `#2`.
Every row must have the same keys.

A test's id is its path relative to the tests directory without the extension: `auth/login`.
Ids are unique by construction, except `x.yaml` next to `x.yml`, which `planRun` rejects.
Ids keep `/`, spaces and brackets, so they are not file names: build artifact paths with
`safeJoin(artifactsRoot, testIdToFileName(id), ...)` (`testIdToFileName` is a reversible,
path-safe `%XX` encoding; `testIdFromFileName` undoes it).

## Sub-flows

A step `flow: <name>` inlines `flows/<name>.yaml` (or `.yml`; names may contain folders, e.g.
`flow: auth/login`). A flow file:

```yaml
description: Sign in from the welcome screen
params:              # optional; a list of required names, or a map of name -> default
  email: null        #   null = required
  remember_me: false
steps:
  - Enter ${params.email} in the email field
  - Set "Remember me" to ${params.remember_me}
  - flow: common/continue      # flows may call flows
```

Called as:

```yaml
- flow: login
  with: { email: "${secrets.email}" }
```

- `with:` values are substituted once, in the caller, then bound to the flow's `${params.x}`.
  Defaults are substituted in the flow file (they may use variables and secrets, not params).
- When a flow declares `params`, unknown `with:` keys and missing required params are errors.
- A flow must not call itself directly or indirectly: `flow cycle: a -> b -> a`, reported at the
  call that closes the cycle. Cycles are found by the flow file's real path, so two names for one
  file (a symlink, or `Login`/`login` on a case-insensitive file system) do not hide a cycle.
- Inlined steps keep their origin: `source.file`, `source.line` and `source.flows` (the chain of
  flow names), so reports can point at the flow file.
- Flow names cannot leave the flows directory.

## Suites, tags and platforms

```yaml
# .apollo/suites/smoke.yaml
name: Smoke
tests: ["**/*.yaml"]      # files, folders or globs relative to the tests dir
tags: [smoke]             # keep tests with any of these tags
exclude_tags: [slow]      # drop tests with any of these tags
```

Selectors (CLI arguments or suite `tests:`) can be a file (`auth/login.yaml` or `auth/login`), a
folder (`auth`), or a glob (`**/*.yaml`, `auth/*.y{a,}ml`, `log?n.yaml`, `[ab]*.yaml`), and may
be comma-separated (commas inside `{...}` or `[...]` belong to the glob). They must stay inside
the tests directory. A missing file suggests close matches, and a glob that cannot be compiled
(`[z-a]`) is a clear selector error (`GlobError`). Braces nest: `{a,b{c,d}}`.

A file with `params:` also takes a row, as `list` prints its id: `auth/login[1]` runs the second
row only. A file whose name ends in such brackets wins over a row.

Filters: `--tag a --tag b` keeps tests tagged `a` **or** `b`; `--exclude-tag` drops a test with
any listed tag and wins over `--tag`. A test whose `platforms` exclude the device platform is
**skipped with a reason** (reported), while tag-filtered tests are just left out.

Tag and platform filters look at each file's `tags` and `platforms` before compiling it, so an
error in a test the run leaves out does not fail the run.

With a suite, CLI selectors and `--tag`/`--exclude-tag` **narrow** the suite: a test runs only if
the suite selects it and the selectors select it, it has one of the suite's `tags` (if any) and
one of the `--tag` values (if any), and none of either exclude list.

## API

```ts
import { findWorkspace, planRun, SpecError } from '@apollo-run/spec';

const workspace = await findWorkspace();
const plan = await planRun({
  workspace,
  env: 'dev',                    // name, path, or a LoadedEnv; omit for the default
  suite: 'smoke',                // optional
  selectors: ['auth/**'],        // optional
  tags: ['smoke'], excludeTags: ['slow'],
  platform: 'android',
});
plan.selected;   // CompiledTest[] to run
plan.skipped;    // { test, reason }[] to report as skipped
plan.env.vault;  // SecretVault for typing and scrubbing
```

Lower-level pieces: `compileTestFile`, `resolveEnv` / `loadEnvFile`, `FlowLibrary`,
`selectTestFiles`, `filterTests`, `loadSuite`, `SecretVault`, `YamlSource` (line-aware Zod
validation), and the Zod schemas `TestCase`, `Step`, `Assertion`, `FlowFile`, `EnvFile`,
`SuiteFile`.

A `CompiledTest` has `id`, `name`, `file`, `relativePath`, `tags`, `platforms`, `timeout_s`,
`max_cost_usd`, `max_actions`, `retries`, `params`/`paramsRow`, the referenced `secrets` names, the
`devices` of a multi-device test (`{ role, platform? }[]`), and `setup` / `steps` /
`expected_state` / `teardown` as resolved steps with flows inlined: `{ kind: 'action', text,
source }`, `{ kind: 'assert', assert, source }`, `{ kind: 'device', action, source }` or
`{ kind: 'remember', as, selector, source }`, each with its role as `device` in a multi-device test.
