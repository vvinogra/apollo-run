# @appolo/spec

The YAML test DSL for appolo-run: schema, loader, env files and secrets, params, sub-flows,
suites, tags and platform filters. Requirements: `openspec/changes/add-test-dsl/` (later
`openspec/specs/test-dsl/`). A full example workspace lives in [`examples/`](../../examples).

## Workspace layout

The workspace root is the nearest directory (walking up from the current one) that holds
`.appolo/` or `appolo.config.yaml`.

```
.appolo/
  tests/        test files, any depth (*.yaml, *.yml)
  flows/        reusable sub-flows: flows/<name>.yaml, flows/auth/<name>.yaml
  env/          env files: env/<name>.yaml
  suites/       suite files: suites/<name>.yaml
```

`appolo.config.yaml` may move these directories (paths are relative to the root and must stay
inside it). This package reads only the `paths:` section; other sections belong to other packages.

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
retries: 1                               # extra attempts after a failure (integer >= 0)
params:                                  # optional: one test case per row
  - { user: ann }
setup: []                                # steps run before `steps`
steps:                                   # required, at least one
  - Tap "Sign in"                        # natural language for the agent
  - assert: { visible: "Home" }          # deterministic check, no LLM
  - flow: login                          # inline a sub-flow
    with: { email: "${secrets.email}" }
expected_state:                          # checked at the end: text for the verifier, or assert
  - The home screen greets the user
  - assert: { not_visible: "Sign in" }
teardown: []                             # steps run after the test, pass or fail
```

Unknown fields are errors (a typo such as `retry:` fails the file instead of being ignored).

### Assertions

| Form | Passes when |
|---|---|
| `{ visible: "text" }` | an element with this text or label is on screen |
| `{ not_visible: "text" }` | no such element is on screen |
| `{ text_equals: { target: "label", value: "text" } }` | the target element's text equals `value` |
| `{ app_in_foreground: "com.example.app" }` | that app is in the foreground |
| `{ checked: "label" }` | the target checkbox or switch is on |

If an `assert:` fails, the test fails, whatever the model says.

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
| `${secrets.x}` | env file `secrets:` | **never at load time**; only when typed on the device |

An unknown reference is an error at its line. A params value or a `with:` value may itself
contain `${variables.x}` or `${secrets.x}`.

YAML note: in a flow-style list (`[...]`) or map (`{...}`), quote values that contain `${...}`:
`steps: ["Search ${params.q}"]`. Block lists (`- Search ${params.q}`) need no quotes.

## Env files

`.appolo/env/<name>.yaml`, chosen with `--env <name>` or `--env path/to/file.yaml`. Without
`--env`: no env files means no env; otherwise `dev` if it exists, else the only file, else an
error listing the choices.

```yaml
app:
  android: com.example.app        # package name
  ios: com.example.app            # bundle id
variables:
  base_url: https://dev.example.com
secrets:
  email: ${APP_TEST_EMAIL}        # must be exactly ${ENV_VAR}
  password: ${APP_TEST_PASSWORD}
```

Each secret is read from the process environment when the env is loaded. A missing or empty
variable is an error naming the env file, line, secret and variable; all missing ones are
reported together.

### Secrets stay placeholders

Compiled tests keep `${secrets.password}` as written, so prompts, logs, reports and screenshot
metadata only ever contain the placeholder. The env's `SecretVault` holds the values:

```ts
env.vault.placeholderFor('password');   // '${secrets.password}'
env.vault.resolve(stepText);            // real values: call ONLY for text typed on the device
env.vault.scrub(text);                  // real values -> placeholders: prompts, logs, artifacts
env.vault.scrubDeep(object);            // the same over JSON-like data (keys too)
```

`scrub` matches the longest secret first (so a secret containing another is replaced whole),
leaves existing placeholder tokens intact, and also catches JSON-escaped, URL-encoded and
HTML-escaped forms of each value. Values shorter than 3 characters are not scrubbed (they collide
with ordinary text); the env loader warns about them. The vault never serialises its values
(`JSON.stringify` and `util.inspect` show placeholders). `resolve` throws on an unknown
placeholder instead of typing it literally.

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
itself uses `${params.x}`, the substituted name is used instead of the suffix. Every row must
have the same keys.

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

- `with:` values are substituted in the caller first, then bound to the flow's `${params.x}`.
- When a flow declares `params`, unknown `with:` keys and missing required params are errors.
- A flow must not call itself directly or indirectly: `flow cycle: a -> b -> a`, reported at the
  call that closes the cycle.
- Inlined steps keep their origin: `source.file`, `source.line` and `source.flows` (the chain of
  flow names), so reports can point at the flow file.
- Flow names cannot leave the flows directory.

## Suites, tags and platforms

```yaml
# .appolo/suites/smoke.yaml
name: Smoke
tests: ["**/*.yaml"]      # files, folders or globs relative to the tests dir
tags: [smoke]             # keep tests with any of these tags
exclude_tags: [slow]      # drop tests with any of these tags
```

Selectors (CLI arguments or suite `tests:`) can be a file (`auth/login.yaml` or `auth/login`), a
folder (`auth`), or a glob (`**/*.yaml`, `auth/*.y{a,}ml`, `log?n.yaml`, `[ab]*.yaml`), and may
be comma-separated. They must stay inside the tests directory. A missing file suggests close
matches.

Filters: `--tag a --tag b` keeps tests tagged `a` **or** `b`; `--exclude-tag` drops a test with
any listed tag and wins over `--tag`. A test whose `platforms` exclude the device platform is
**skipped with a reason** (reported), while tag-filtered tests are just left out.

## API

```ts
import { findWorkspace, planRun, SpecError } from '@appolo/spec';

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
`max_cost_usd`, `retries`, `params`/`paramsRow`, the referenced `secrets` names, and
`setup` / `steps` / `expected_state` / `teardown` as resolved steps:
`{ kind: 'action', text, source }` or `{ kind: 'assert', assert, source }`, with flows inlined.

## Provenance

`secrets.ts`, `env.ts`, `selection.ts` and `workspace.ts` are derived from finalrun-agent
(Apache-2.0) `packages/common` (repoPlaceholders, testLoader, testSelection, workspace), including
the secret placeholder and scrubbing behaviour of finalrun PRs #175 and #178.
