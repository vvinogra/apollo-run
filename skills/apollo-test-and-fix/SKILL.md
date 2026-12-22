---
name: apollo-test-and-fix
description: Drive the full apollo-run loop for a feature, generate or update tests, run them, diagnose failures from the run's verdicts and traces, fix the app (or, when the test is wrong, the test) and re-run until green. Use for "verify this feature with apollo", "debug this failing apollo test", "make the checkout tests pass", or as the definition-of-done check after a UI change.
license: Apache-2.0
---
<!--
Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by apollo-run.
Based on skills/finalrun-test-and-fix/SKILL.md.
Changes: rewritten for apollo-run: runs and diagnosis through the apollo MCP server (run_tests,
get_run, inspect_trace and its verdict sources) or `apollo-run run` and its artifacts, triage by
verdict source (assertion, verifier, step, replay, budget, infra), and apollo's replay cache.
-->

# apollo-run test and fix loop

You own the loop **generate, run, diagnose, fix, re-run** for apollo coverage of a feature. You do
not replace **apollo-generate-test** (writing tests) or **apollo-use-cli** (running them and reading
results): you call on them in order and keep the loop moving until the run is green or truly
blocked.

The session's plan, acceptance criteria and changed files are your starting point.

## Principles

- **Bugs you spot while reading code are hypotheses.** Note them (file, line, what you suspect,
  which test step would exercise it) and make sure a test covers that path. Do not fix them before
  a run has shown the failure: a fix made first hides what the test catches.
- **Generate and validate before you run; run before you fix.** Tests first (apollo-generate-test),
  compiled without errors (`list_tests`), then a run, then the evidence, then a fix.
- **Fix the app first, the test second.** A failed run means the app does not meet the acceptance
  criteria unless the evidence says the test is wrong (it asserted a toast, named a label the app
  never had, or demanded a position the feature does not promise). Never weaken a check just to get
  green.
- **Assertions are evidence.** A failed `assert:` is deterministic: the screen did not match. Do not
  argue it away with a model's opinion.
- **The run's records are the truth.** Diagnose from `get_run`, `inspect_trace` and the artifacts,
  never from the YAML alone, and do not summarize a failure you have not read.
- **Never invent secrets or env values.** A run blocked on a missing variable or API key goes back
  to the user with the exact name.
- **Stop only when green or blocked**: no device available, a secret only the user can provide, a
  spending limit reached, or the user opted out. A failed step is input to the loop, not the end.

## Workflow

### 1. Explore and generate

Use **apollo-generate-test** with the session's plan, criteria and files. While exploring, do not
edit app code; record hypotheses instead. Come back when the new or changed tests compile
(`list_tests` shows no error for them).

### 2. Run

Use **apollo-use-cli**. In short:

- **Ask whether to rebuild the app or use the existing build** before running, and where the build
  is. With a fresh build, point the env file's `app_file` at it (the run installs it once on each
  device it leases, Android and iOS; if you installed it yourself, run with `install: false` /
  `--no-install`).
- **Run only the tests you touched**: `run_tests { tests: [...] }` (or `apollo-run run <files>`), so the
  first failure shows up fast. Run a suite only when the user asks, for example before sign-off.
- Pass `env` when there are several env files and no `dev`, and `platform` or `device` when it
  matters.
- Poll with `get_run { runId, waitS: 45 }` until the run is done. If a result holds a `question`, no
  model is configured and you are it: answer with `answer_run` (see **apollo-use-cli**).

If it passes, report the result and stop.

### 3. Read the failure

For each failed test, before you write anything to the user:

1. `get_run`: the test's status, failure type and message.
2. `inspect_trace { runId, testId }`: every step's status and **verdict source**, and the first step
   that did not pass in detail (the planner's reasoning, actions, assertions, the screen's
   elements). Look at that step's screen: `includeScreenshot: true`, or the screenshot path.
3. For a retried test, compare attempts (`attempt: 1`, ...): a test that passes on retry is flaky,
   which is a finding in itself.

For a CLI run from the workspace root, `runId` is `"cli"`. Without the MCP server, read
`summary.json` and the failed test's `events.jsonl` and screenshots (apollo-use-cli lists where).

### 4. Classify

| Evidence | Likely cause | Fix |
| --- | --- | --- |
| Verdict source `assertion`; the screen shows the app in the wrong state (missing item, wrong value, wrong screen) | App bug | **App code** |
| `assertion`, but the screen shows the right state and the selector is off (renamed label, several matches, text in another element) | Selector too loose or wrong | **Test**: an `id:` or `role:` selector, the real label |
| `verifier`: the expected state was judged false and the screen confirms it | App bug, or the requirement changed | **App code**, unless the acceptance criteria say the new behaviour is right (then the **test**) |
| `verifier` on something vague ("the page looks right") | Unverifiable expectation | **Test**: a concrete expectation, or an `assert:` |
| `step`: the agent could not find or ground an element that is plainly on screen | Step wording too strict or ambiguous | **Test**: name the visible label, drop needless position words |
| `step`: the element really is missing, the app shows an error or crashed | App bug | **App code** |
| `step` with a refused action (home screen, deep link, permissions, device settings) | The step asks for something the runner does not allow | **Test**: reach the state through the app's UI, or use a `device:` step |
| A check on a toast or snackbar that comes and goes | Ephemeral UI | **Test**: check the lasting result instead |
| Steps before the failure have source `replay` (from the cache, no model call) and the failing step starts on a screen they should not have led to | A cached action that the changed app no longer means (a miss is re-run live and healed, a wrong hit is not) | Re-run with `cache: "update"` (`--cache update`) to rule the cache out |
| `budget`: the time, cost or action limit was hit | A loop (often a test or app problem), or a limit too tight for a long flow | Read the steps first; raise `timeout_s` / `max_cost_usd` / `max_actions` only for a genuinely long flow |
| `infra`, or an error before the test started (no device, install failed, missing secret or API key) | Environment | **Neither**: hand off with the exact command or variable |

When nothing fits cleanly, assume **app code**.

### 5. Fix

- **App code:** edit it in this repository. Keep the fix narrow: no refactors around it, no
  defensive branches for cases that cannot happen.
- **Tests:** small wording or selector changes, edit in place. Anything bigger (new setup, new edge
  cases, env changes, new files) goes back through **apollo-generate-test**, so its rules
  (idempotent setup, allowed actions, secrets as placeholders) apply.
- **Never** delete an assertion, weaken `expected_state` to something always true, or skip a failing
  test to get green.

### 6. Re-run

Validate again (`list_tests`). If app code changed, ask whether to rebuild before running; then
re-run the same tests that failed (not the whole suite unless asked): `run_tests { tests: [...] }`,
or after a CLI run `apollo-run run --last-failed`, which reads them from the last `summary.json`. Go
back to step 3 until green.

### 7. Stop

- **Green:** report it, with the run's summary and report paths.
- **Blocked:** no device or simulator here, a secret or API key only the user can set, the cost
  limit reached, or the user opted out. Say precisely what blocks the loop and give the exact
  command for the user to run themselves, for example
  `apollo-run run auth/login.yaml --env staging --platform ios`.

## What this skill does not do

- Write tests, choose folders or change env files: **apollo-generate-test**.
- Explain flags, models config, artifacts or troubleshooting of the CLI and MCP tools:
  **apollo-use-cli**.
- Reproduce a reported bug by driving the device yourself (host mode): **apollo-reproduce-bug**,
  then **apollo-fix-app**.
- Invent credentials, relax checks to get green, or call a task done without a green run (unless
  blocked).
