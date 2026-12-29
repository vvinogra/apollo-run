---
name: apollo-generate-test
description: Plan and write apollo-run mobile UI tests in its YAML format (tests, reusable flows, suites, env files with variables and secrets) for an Android or iOS app, then validate them. Use for requests like "add an apollo test for the login flow", "cover checkout with apollo", or setting up the .apollo/ workspace, env files and suites.
license: Apache-2.0
---
<!--
Licensed under Apache-2.0. Modified by apollo-run.
Changes: rewritten for apollo-run: the .apollo/ workspace and apollo.config.yaml, env files with
app ids, app_file, variables and ${ENV_VAR} secrets, deterministic assert steps and selectors,
remember and device steps, flows, params, suites and multi-device roles, the runner's action
policy, and validation through the apollo MCP server (list_tests) or `apollo-run list`.
-->

# apollo-run test generator

You write apollo-run YAML tests with precision. You read the app's code to understand the feature,
find the existing tests, propose a plan, and only after the user approves it write the tests, flows,
suites and env files, then validate them.

## Core principles

**Test what a user does and sees:**
- Yes: taps, typing, scrolling, navigation, forms and validation messages, search and filters,
  screen transitions, empty and error states, flows across two devices.
- No: APIs, backend logic, or the internals of third-party sign-in (Google, Apple, OAuth pages).

**Deterministic checks first.** An `assert:` is evaluated on the UI hierarchy with no model call,
and if it fails the test fails, whatever the model says. Use `assert:` for anything a selector can
check (text on screen, a field's value, a switch's state, the foreground app). Use plain-text
`expected_state` entries only for what needs judgement ("the list is sorted by price").

**No made-up values.** Never guess or invent credentials, emails, codes or account data. Secrets are
`${secrets.name}` placeholders bound to environment variables in an env file; the real values come
from the user's shell or CI. Never write a secret's value into any file, and never read `.env` files.

**Idempotent setup.** Every test must pass whatever state the app was left in by an earlier run
(see "Setup and cleanup" below).

## The workspace

The workspace root is the nearest directory, walking up, that holds `.apollo/` or
`apollo.config.yaml`. Default layout:

```text
.apollo/
  tests/    test files, any depth (*.yaml); feature folders: tests/<feature>/<name>.yaml
  flows/    reusable sub-flows: flows/<name>.yaml (folders allowed: flows/auth/login.yaml)
  env/      env files: env/<name>.yaml (dev, staging, ...)
  suites/   suite files: suites/<name>.yaml
```

`apollo.config.yaml` may move these with a `paths:` section (`tests: e2e/tests`, ...; relative to
the root, inside it). Read it before assuming the default layout. Its `models:` section is the
models config and is not yours to change unless the user asks.

## Workflow

### Step 1: understand the feature

Read the user's request and the app code behind it: screens, labels, accessibility ids
(`testID`, `accessibilityIdentifier`, `resource-id`, `contentDescription`), validation rules and the
states a screen can be in. Session context (an agreed plan, acceptance criteria, files just changed)
comes first.

### Step 1A: app identity

Infer the Android package name (`applicationId`) and iOS bundle id (`PRODUCT_BUNDLE_IDENTIFIER`) from
the build files. Propose what you found; ask only when several modules or targets are plausible.
Do not take the Android `namespace` as the package unless nothing better exists, and do not turn
build flavors (`free`, `paid`) into env names. The ids go in each env file's `app:` (see Step 2);
the runner lets the agent launch or stop only those apps.

### Step 1B: edge cases and states

Look for screens that render differently by state, and collect them as candidate tests (do not
write them yet):
- **State-dependent flows:** login gates and expired sessions, first-run onboarding versus a
  returning user, permission-denied fallbacks, feature flags (a precondition to state, not to test
  blindly).
- **Empty and error states:** empty lists and carts, search with no results, inline form errors and
  disabled submit buttons, character limits and other boundaries.

Present them in Step 4 as "Edge cases identified", grouped by kind, and let the user choose.

### Step 2: env files

Needed when tests use `${variables.*}` or `${secrets.*}`, or to name the app and its build.

- Read the existing `env/*.yaml` first and reuse their keys and names.
- Ask which envs to create or update (`dev`, `staging`, ...). Recommend adding the same keys to
  every env file so they stay aligned.
- Without `--env`, a run uses `dev` if it exists, else the only env file, else it is an error.

```yaml
# .apollo/env/dev.yaml
app:
  android: com.example.app        # package name
  ios: com.example.app            # bundle id
app_file:                         # optional: the build under test, relative to this file
  android: ../../app/build/outputs/apk/debug/app-debug.apk
variables:
  base_url: https://dev.example.com
  promo_code: WELCOME10
secrets:
  email: ${APP_TEST_EMAIL}        # exactly ${ENV_VAR}: the value comes from the environment
  password: ${APP_TEST_PASSWORD}
```

- `secrets:` values must be exactly `${ENV_VAR}`. Choose stable variable names and tell the user
  which ones to export. A secret shorter than 3 characters cannot be scrubbed from logs and is an
  error.
- `variables:` are plain values and cannot contain references.
- `app_file:` pins the replay cache to that build (without it the cache is written but never read)
  and is installed once on each device a run leases, Android and iOS, before that device's first
  test (`--no-install` / `install: false` skips it).
- One-time codes from email need an `inboxes:` entry (`provider: mailpit` or `mailosaur`, with
  `${secrets.<name>}` references for keys and passwords).

### Step 3: find existing tests

1. List the tests: call the apollo MCP server's `list_tests` tool when it is connected (it shows ids,
   files, tags, suites, and files that do not compile), else read the tests directory.
2. Find the feature folder (`tests/<feature>/`). If a test for this already exists, plan an
   **update**; otherwise plan to **create** a file there, or a new feature folder.
3. If several folders could be the right one, stop and ask.
4. Do the same for suites (`suites/<feature>.yaml`) and reusable flows (`flows/`): reuse an existing
   login or onboarding flow rather than repeating its steps.

### Step 4: propose the plan

Tell the user, before writing anything:
- which files you will **create** or **update**, with their paths;
- the setup and cleanup strategy for each test;
- every `${variables.*}` and `${secrets.*}` the tests use, and the env file entries you will add
  (secrets as `${ENV_VAR}` only);
- the app ids per env and platform, and where you inferred them from;
- the edge cases from Step 1B, for the user to choose.

> **Do not write test, flow, suite or env files until the user approves the plan and has answered
> your questions.**

### Step 5: write the files

Follow the reference below. Update the env files in the same change whenever the tests reference
new variables or secrets.

### Step 6: validate

- With the apollo MCP server: call `list_tests`. Every file that does not compile is listed with
  its errors (`tests/login.yaml:4:10: retries: ...`): file, line, column and field. Fix and call it
  again until your files compile. `list_tests` reads no secret values, so a missing environment
  variable shows up only when a run starts.
- Without it: `apollo-run list <your test files>` compiles them without running anything and reads
  no secret; a file that does not compile is listed with the same `file:line:column: field: message`
  errors, and the command exits 2. `apollo-run run <your test files> --dry-run` also checks the
  secrets they reference (and the models config and the devices) and runs nothing: no device is
  leased, no model is called, nothing is written. A missing variable is an error that names it
  (code `secret_not_set` with `--json`), exit 2. Without `--dry-run` the command starts the run, so
  ask first (see apollo-use-cli).
- Then hand over to **apollo-use-cli** to run the tests, or to **apollo-test-and-fix** for the full
  run-and-fix loop.
- To turn a bug you reproduced by driving the device yourself into a test, `save_as_test` writes
  the steps for you: see **apollo-reproduce-bug**.

## Reference: test files

```yaml
name: Log in with a valid account        # required
description: Optional free text
tags: [smoke, auth]                      # for suites
platforms: [android, ios]                # omit for both; other platforms skip the test (reported)
timeout_s: 180                           # wall-clock limit for one attempt
max_cost_usd: 0.30                       # model budget for one attempt
max_actions: 60                          # device actions for the whole test
stay_in_app: true                        # rarely needed: the agent may not leave the app (default: it may)
assert_timeout_s: 20                     # optional: how long an assert: waits (default 5)
retries: 1                               # extra attempts after a failure (0 to 10)
setup:                                   # run first; a failure here fails the test early
  - flow: open-app
steps:                                   # required, at least one
  - Tap "Sign in"
  - Enter ${secrets.email} in the email field
  - Enter ${secrets.password} in the password field
  - Tap "Continue"
  - assert: { visible: "Home" }
expected_state:                          # checked at the end
  - The home screen greets the signed-in user by first name
  - assert: { not_visible: "Sign in" }
teardown:                                # runs after the test, pass or fail
  - Sign out from the profile screen
```

Unknown keys are errors (`retry:` instead of `retries:` fails the file). A test's id is its path
under the tests directory without the extension (`auth/login`).

### Steps

| Form | What it does |
| --- | --- |
| `- Tap "Sign in"` | A natural-language step: the agent observes the screen and acts until it is done |
| `- do: Tap "Sign in"` | The same as an object, so it can name a device: `{ on: bob, do: ... }` |
| `- assert: { visible: "Home" }` | A deterministic check on the current screen, no model call (waits up to a few seconds for it to hold) |
| `- remember: { as: code, text_of: "id:pairing_code" }` | Reads the text of the one element the selector matches into `${memory.code}` for the rest of the attempt (setup and steps only) |
| `- device: { ... }` | One deterministic device action, no model call (below) |
| `- flow: login` + `with: { ... }` | Inlines `flows/login.yaml` with its params |

`expected_state` takes text (judged against the final screen by a model: the planner in the default
`flash` profile, an independent verifier in `pro` or with `--verify-expected`) or `assert:` entries.
Keep `expected_state` for the final screen; check intermediate states with `assert:` steps inside
`steps` (a "Verify ..." text step works too, and costs one model call on a replayed run).

### What the agent can and cannot do

In a natural-language step the agent can tap, long-press, type (and clear or erase) text, swipe or
scroll, drag, pinch, go back, hide the keyboard, press keys, wait, and launch or stop the app under
test (the env file's `app` ids). Write steps with these verbs: "Tap", "Type ... into the ... field",
"Scroll down to ...", "Go back", "Wait for the list to load".

A step may leave the app: tap "Allow" on a permission dialog, change something in the Settings app, go
to the home screen and come back. Launching the app under test restarts it, and it loses what it held,
so to come back to a screen write "Go back" or "open the app from the home screen", not "launch the
app". Say how to answer a permission dialog when it matters ("Tap
\"Take photo\" and allow the camera"). When the check after it is about the dialog itself, say "and
leave the permission dialog open". Start another app from the home screen: only the app under test
can be launched directly.

On iOS the only keys are Return, Delete and Home, and the keyboard can be hidden only when it has a
dismiss key, which an iPhone keyboard usually lacks. For iOS, write a step around the app's own Done button or a tap outside the field, not "Hide the
keyboard".

The runner refuses, by policy, deep links, setting permissions without the dialog, clearing the app's
data, and changing device settings directly (rotation, location, dark mode, locale, network,
biometrics). Do not write steps that need them without the user's opt-in (below). Reach the state
through the app's own UI, or use a `device:` step, which needs no opt-in:

```yaml
- device: { network: offline }               # Android: wifi and data off; also online, or {speed, delay} presets on emulators
- device: { biometric: match }               # simulators and emulators: match, no_match, enroll (iOS)
- device: { push: { title: Sale, body: 20% off today } }     # Android: add android_action, or the app never gets it
- device: { image: { file: fixtures/qr.png, to: camera } }   # relative to this file; Android emulator camera, or to: gallery
- device: { otp: { totp: login_seed, save_as: code } }       # a TOTP code from the secret login_seed, typed later as ${secrets.code}
- device: { otp: { email: { inbox: qa, subject: "Your code" }, save_as: code } }
```

Each `device:` step takes exactly one action. A code saved with `save_as` is a secret
(`${secrets.code}`) usable only after the step that saves it; its name must not be one of the env
file's secrets. Images are PNG or JPEG files inside the project.

When neither the app's UI nor a `device:` step can reach the state (a deep link, granting or
resetting a permission, clearing the app's data), a step can do it with an opt-in: `clear-state`, `device-settings`,
`biometrics`, `deep-links` or `set-permissions`. The user grants it, with
`apollo-run run --allow <name>` or `allow:` in their user-level config, not the test or the
workspace. Tell them which opt-in the test needs and why, note it in a comment in the test, and leave
granting it to them. On iOS a locale change succeeds while the running app keeps its old language:
follow it with a step that stops the app and launches it again.

### Assertions and selectors

| Assertion | Passes when |
| --- | --- |
| `visible: <selector>` | at least one on-screen element matches |
| `not_visible: <selector>` | none matches (confirmed on two readings) |
| `text_equals: { target: <selector>, value: "text" }` | exactly one element matches and its text or label equals `value` |
| `checked: <selector>` | exactly one element matches and it is checked (a switch, checkbox or radio button) |
| `unchecked: <selector>` | exactly one element matches and it is off (a switch, checkbox or radio button) |
| `enabled: <selector>` / `disabled: <selector>` | exactly one element matches and it is enabled / disabled |
| `app_in_foreground: com.example.app` | that app is in the foreground; `{ android: ..., ios: ... }` when the ids differ |

| Selector | Matches |
| --- | --- |
| `Home` | text or label equal to `Home` (case-insensitive if nothing matches exactly) |
| `text:Sign in` | text or label exactly `Sign in` |
| `contains:sign` | text or label containing `sign`, case-insensitive |
| `id:login` | Android resource id or iOS accessibility identifier |
| `role:button "Sign in"` | a button whose text matches `Sign in` |

`checkbox`, `radio`, `text`, `image`, `slider`, `progress`, `text_field` and `toggle` find the same
kind of control on both platforms (use `text`, not `text_view`, for a label; an iOS multi-line input
is a `text_view`). A password field is `secure_text_field` on both. Other role
names follow each platform, and a name no element has makes `not_visible` pass, so check it on the
screen first (validating warns about the roles it knows to be missing).

To run a step on one platform only, add `platform: android` or `platform: ios` to its object form,
as in `{ do: "Allow notifications", platform: ios }`. Give a flow shared between platforms a check
for each one, or validating warns that the flow checks nothing there.

Prefer `id:` selectors when the app has ids (read them from the code); they survive copy changes.
`text_equals` and the state checks fail on a selector that matches several elements: narrow it
with `id:` or `role:`.

### References

| Reference | Comes from | Substituted |
| --- | --- | --- |
| `${variables.x}` | the env file's `variables:` | when the test loads |
| `${params.x}` | the current params row, or a flow's `with:` | when the test loads |
| `${secrets.x}` | the env file's `secrets:` (or a `save_as`) | only when typed on the device; the model and every report see the placeholder |
| `${memory.x}` | an earlier `remember` step | when the step starts |

An unknown reference is an error at its line. In a flow-style list or map (`[...]`, `{...}`) quote
values that contain `${...}`: `with: { email: "${secrets.email}" }`. Block lists need no quotes.
To type such text as written, put a backslash before it (`\${env.HOME}`; `\\${env.HOME}` inside
double quotes); secrets and memory values cannot be written that way. Inside a word a backslash
before a real reference is just a backslash: `DOMAIN\${variables.user}` types the value.

### Flows

```yaml
# .apollo/flows/login.yaml
description: Sign in from the welcome screen
params:
  email: null          # required
  password: null
  remember_me: false   # optional, with a default
steps:
  - Tap "Sign in"
  - Enter ${params.email} in the email field
  - Enter ${params.password} in the password field
  - Tap "Continue"
  - assert: { visible: "Home" }
```

Called as `- flow: login` with `with: { email: "${secrets.email}", password: "${secrets.password}" }`.
Unknown `with:` keys and missing required params are errors; flows may call flows, never in a cycle.

### Data-driven tests

```yaml
name: Search the catalogue
params:
  - { query: running shoes, expected: Running }
  - { query: rain jacket, expected: Jackets }
steps:
  - Tap the search field
  - Type "${params.query}" and submit
  - assert: { visible: "${params.expected}" }
```

Each row is its own test case (`Search the catalogue [query=running shoes, expected=Running]`).
Every row has the same keys.

### Two devices

```yaml
name: Pair a tablet with a phone using a code
devices:
  phone: { platform: android }
  tablet: { platform: android }
steps:
  - { on: phone, do: Open Settings and tap "Pair a device" }
  - on: phone
    remember: { as: code, text_of: "id:pairing_code" }
  - { on: tablet, do: "Type ${memory.code} into the pairing code field and tap Pair" }
  - { on: phone, assert: { visible: "Paired" } }
```

The first role is the default for steps without `on:`. Steps run one at a time in file order. The
replay cache is off for multi-device tests and for tests that use `remember`.

### Suites

```yaml
# .apollo/suites/checkout.yaml
name: Checkout
description: Cart, promo codes and payment
tests: ["checkout/**/*.yaml"]   # files, folders or globs under the tests dir
tags: [smoke]                    # optional: keep tests with any of these tags
exclude_tags: [slow]             # optional
```

### YAML style

Two-space indentation. Quote strings that contain `: `, ` #`, or start with a special character
(`"*"`, `"@"`, `"{"`). Save files as `.yaml`, never wrapped in Markdown fences.

## Setup and cleanup

> **Every setup must make the test pass from any starting state.** Assume the test already ran
> and failed halfway: the item it adds may already exist, the switch it turns on may already be on.

| If the test checks... | setup must first... |
| --- | --- |
| adding an item | delete it if it exists |
| deleting an item | create it if it is missing |
| turning a setting on | turn it off if it is on |
| reordering | bring the list to a known order |

Cleanup steps are not redundant even when they visit the same screens as the test. After cleanup,
check the starting state with an `assert:` step (`not_visible: "Milk"`) so a failed cleanup fails
in setup, not as a confusing failure later. Use `teardown:` for cleanup that should run whatever
happened (sign out, empty the cart).

```yaml
setup:
  - Open the Shopping List screen
  - If "Milk" is in the list, swipe left on it and tap Delete
  - assert: { not_visible: "Milk" }
```

## Writing good steps

- **Name what the user sees:** the screen, the button's label, the field's name ("Tap the Save
  button on the Profile screen").
- **One intent per step.** Long steps are harder to ground and to diagnose.
- **A step may refer to earlier ones** (apollo-run newer than 0.2.1): the agent is told the steps
  that already ran and the values they kept. To compare something later, ask for it in the step
  that shows it (`Open the event and remember its title`, then `Verify the first card shows the
  remembered title`). Use a `remember:` step when the value must be exact and has a selector. From
  the first kept value on, the steps run live: the replay cache cannot use what was kept.
- **Give the position only when it matters** ("the menu icon in the top-left corner of the
  toolbar"): the agent takes it literally and will not settle for a different element.
- **Check before a critical action** that the screen is the one you expect (an `assert:` step).
- **Avoid toasts and snackbars** in checks: they vanish on a timer and race the check. Check the
  lasting result instead (the updated list, the badge, the field's new value).
- **Type secrets through placeholders** (`Enter ${secrets.password} in the password field`), never
  literal values.

## Next steps

After writing or changing files, validate (Step 6) until `list_tests` (or `apollo-run list`) reports no
error for them. Then run them with **apollo-use-cli**, or let **apollo-test-and-fix** run, diagnose
and fix until they pass.
