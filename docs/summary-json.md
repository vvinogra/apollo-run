# summary.json

`apollo-run run` writes three reports to its artifacts directory (`--artifacts`, default
`./artifacts`): `junit.xml` and `summary.md` when a run ends, and `summary.json` from the moment
the run starts its tests. This page describes `summary.json`, the run as data: what each field
means, the JSON Schema it conforms to, and what may change without notice and what may not.

A run started by the MCP server (`run_tests`) writes the same file to `artifacts/mcp/<run id>/`,
once, when the run ends: follow such a run with `get_run`.

## When it is written

By `apollo-run run`: three times or more per run, each time as a whole file that replaces the one before in one step
(a temporary file, then a rename), so a reader sees one complete summary or the next, never half
of one:

1. **When the run starts its tests**: the moment its first test asks for a device. `state` is
   `running`, `outcome` and `exitCode` are null, and every test is listed as not finished (status
   `skipped`, type `not-finished`).
2. **After every test finishes**: that test now has its verdict, the others are still listed as
   not finished. Writes are at least 200 ms apart, so tests that end at the same moment share one;
   the file catches up within that time.
3. **When the run ends**, whatever the outcome: passed, failed, an infrastructure error, stopped
   by its cost limit or cancelled. `state` is `done`, and `outcome` and `exitCode` are set.

So while a run goes, and after it was killed, `summary.json` says how far it got:

```bash
jq -r '"\(.state): \(.totals.tests - .totals.notFinished - .totals.platformSkipped) of \(.totals.tests - .totals.platformSkipped) tests done, \(.totals.failed + .totals.errors) not passed"' artifacts/summary.json
```

Check `state` before you trust `outcome`: a file whose `state` is `running` describes a run that
is still going or was killed (the file cannot tell which), and has no verdict on the run. The
report viewer (`apollo-run report`) does the same: it shows such a run as in progress, and as
unfinished once nothing in it has changed for 10 minutes.

`junit.xml` and `summary.md` are written only when the run ends. Neither format can say that a run
is still going, so there is none until then: when a run starts its tests it removes the previous
run's `junit.xml` and `summary.md`, and only then puts its own `summary.json` in place. The
directory therefore never holds one run's `summary.json` next to another run's reports. A killed
run leaves `summary.json` (`state: running`) and no `junit.xml` or `summary.md`.

`apollo-run run --last-failed` reads this file to pick the tests to run again: the ones with status
`failed` or `error`, the skipped ones whose type is not `platform` (not finished, or not started),
those with `noDevice: true` (no device of their platform was connected), and with `--strict` the
`flaky` ones, and the same from `notRerun` (what a narrowed rerun left out). Under `--last-failed` a test listed for another reason than `noDevice` is not skipped
for a missing device: it ends as `not run: no device`. A row of `params` is found by its `params`,
not by the number in its `id`.

**A run whose configuration fails writes nothing.** No `summary.json`, `junit.xml` or `summary.md`,
no artifacts directory, and nothing is deleted: reports of an earlier run stay as they were. The
problem is on stderr (and, with `--json`, in the result on stdout) and the exit code is 2.
`apollo-run run --dry-run` reports the same problems without starting anything. Configuration is
everything checked before the first test asks for a device:

- the workspace, and the test selection: paths, `--suite`, `--tag`, `--exclude-tag`, `--env`, and
  the test, flow, suite and env files they name;
- the models config, and `limits:` and `allow:` in the user-level config;
- the run's own settings (`--shards`, the cost limits);
- what `--capture-network` needs (an Android run, a usable mitmdump);
- a selection that leaves no test: nothing matched, or `--platform` skipped every test.

So after exit code 2, do not read `summary.json`: if one is there, it is an earlier run's (with
its `junit.xml` and `summary.md`, all three untouched). In CI, check the exit code first, or that
the file exists in a fresh checkout, or read the result of `apollo-run run --json`, whose `reports`
is null when the run wrote none.

Two cases that look similar are not configuration errors, and do write the reports: every selected
test was skipped because no usable device of its platform is connected (exit 3, the tests are
listed as skipped), and a run cancelled before its first test started (exit 4, the tests are listed
as not started).

## Example

```json
{
  "schemaVersion": 2,
  "state": "done",
  "outcome": "failed",
  "exitCode": 1,
  "suiteName": "shop-app",
  "startedAt": "2026-12-20T09:30:00Z",
  "durationMs": 151200,
  "totals": { "tests": 3, "passed": 1, "flaky": 0, "failed": 1, "errors": 0, "skipped": 1, "platformSkipped": 1, "notFinished": 0 },
  "costUsd": 0.1588,
  "cache": { "hits": 3, "misses": 1, "healQueued": 0, "healed": 0 },
  "timings": {
    "plan": { "count": 1, "totalMs": 2400, "maxMs": 2400 },
    "perform": { "count": 4, "totalMs": 1900, "maxMs": 700 },
    "settle": { "count": 4, "totalMs": 2600, "maxMs": 900, "capped": 0, "waitedMs": 1500 }
  },
  "tests": [
    {
      "id": "auth/login",
      "name": "auth/login",
      "file": ".apollo/tests/auth/login.yaml",
      "params": null,
      "status": "passed",
      "type": null,
      "reason": null,
      "budgetScope": null,
      "message": "all steps passed",
      "durationMs": 41250,
      "costUsd": 0.0312,
      "retriedCostUsd": 0,
      "attempts": 1,
      "cache": { "hits": 3, "misses": 1, "healQueued": 0, "healed": 0 },
      "artifacts": ["artifacts/tests/auth/login/events.jsonl", "artifacts/tests/auth/login/screenshot-0001.png"],
      "flakyFailures": []
    },
    {
      "id": "checkout",
      "name": "checkout",
      "file": ".apollo/tests/checkout.yaml",
      "params": null,
      "status": "failed",
      "type": "assertion",
      "reason": null,
      "budgetScope": null,
      "message": "assert text_equals failed: id=total",
      "durationMs": 109000,
      "costUsd": 0.1276,
      "retriedCostUsd": 0.0405,
      "attempts": 2,
      "cache": null,
      "artifacts": ["artifacts/tests/checkout/events.jsonl", "artifacts/attempts/2/checkout/events.jsonl"],
      "flakyFailures": ["assert text_equals failed: id=total"]
    },
    {
      "id": "face-id",
      "name": "face-id",
      "file": ".apollo/tests/face-id.yaml",
      "params": null,
      "status": "skipped",
      "type": "platform",
      "reason": null,
      "budgetScope": null,
      "message": "test runs on ios only; the device is android",
      "durationMs": null,
      "costUsd": null,
      "retriedCostUsd": null,
      "attempts": null,
      "cache": null,
      "artifacts": [],
      "flakyFailures": []
    }
  ],
  "problems": [],
  "budget": { "costUsd": 0.1588, "limitUsd": 20, "exceeded": false, "actionsUsed": 12 }
}
```

Two things to pull out of it in a CI step:

```bash
jq -r '.outcome' artifacts/summary.json
jq -r '.tests[] | select(.status == "failed" or .status == "error") | "\(.id): \(.message)"' artifacts/summary.json
```

The same run a little earlier, while `checkout` was running (the first test has its verdict, the
second has none yet):

```json
{
  "schemaVersion": 2,
  "state": "running",
  "outcome": null,
  "exitCode": null,
  "suiteName": "shop-app",
  "startedAt": "2026-12-20T09:30:00Z",
  "durationMs": 41900,
  "totals": { "tests": 3, "passed": 1, "flaky": 0, "failed": 0, "errors": 0, "skipped": 2, "platformSkipped": 1, "notFinished": 1 },
  "costUsd": 0.0312,
  "cache": { "hits": 3, "misses": 1, "healQueued": 0, "healed": 0 },
  "tests": [
    { "id": "auth/login", "status": "passed", "type": null, "message": "all steps passed", "...": "as above" },
    {
      "id": "checkout",
      "name": "checkout",
      "file": ".apollo/tests/checkout.yaml",
      "params": null,
      "status": "skipped",
      "type": "not-finished",
      "reason": null,
      "budgetScope": null,
      "message": "not finished: it had not started when this summary was written",
      "durationMs": null,
      "costUsd": null,
      "retriedCostUsd": null,
      "attempts": null,
      "cache": null,
      "artifacts": [],
      "flakyFailures": []
    },
    { "id": "face-id", "status": "skipped", "type": "platform", "...": "as above" }
  ],
  "problems": [],
  "budget": { "costUsd": 0.0312, "limitUsd": 20, "exceeded": false, "actionsUsed": 4 }
}
```

## Fields

Every field is always present unless the table says otherwise; a value that does not apply is
`null`, not left out. Messages have secret values masked, like every other report.

### The run

| Field | Type | What |
| --- | --- | --- |
| `schemaVersion` | `2` | The version of this format. See [Compatibility](#compatibility). |
| `state` | `running` or `done` | `running`: the run was still going when the file was written, so this is what was known so far. `done`: the run ended, and this is its final summary. In every file `apollo-run run` writes since the field was added; a file without it is a final summary of an older apollo-run. |
| `outcome` | string or null | The name of `exitCode`: `passed`, `failed`, `config_error`, `infra_error` or `stopped`. Null while `state` is `running`; otherwise null only from a writer that did not know it, and `apollo-run run` always does. `config_error` is rare in a file, as a run whose configuration fails before its first test writes none. |
| `exitCode` | `0` to `4`, or null | The exit code of `apollo-run run`: 0 every test passed, 1 a test failed, 2 a usage or configuration error, 3 an infrastructure error (a device, driver, install or provider), 4 the run was stopped (its cost limit, or a cancel). When several apply, the first of 2, 4, 3, 1 wins. Null while `state` is `running`. A failure to write the reports themselves is in the process exit code only. |
| `suiteName` | string | The run's name: the name of the workspace directory. |
| `suite` | object, absent without `--suite` | The suite the run took: `name` (string) and `description` (string or null), as the suite file has them. |
| `flows` | array, absent when no flow is called | The flows the run's tests call, once each, sorted by `flow`: `flow` (the value of `flow:`), `name` and `description` (string or null, as the flow file has them). A test skipped for its platform adds none; a `flow:` call limited to another `platform:` is still listed. |
| `startedAt` | string or null | When the run started: ISO 8601, UTC, to the second (`2026-12-20T09:30:00Z`). |
| `durationMs` | number or null | How long the run took, in milliseconds (so far, while `state` is `running`). |
| `totals` | object | How many tests ended how; see below. |
| `costUsd` | number | The tests' model spend in USD: the sum of their `costUsd` (of the tests that have finished, while `state` is `running`). |
| `cache` | object or null | The tests' replay-cache counts, summed; null when no test read the cache. |
| `timings` | object or null | Where the run's time went per action phase, summed over its tests; see below. Null when no test reported any. |
| `tests` | array | The tests that have a result in suite order, then the tests the run did not start, then (while `state` is `running`) the tests not finished yet, then the tests skipped for their platform. Every test of the run is in every file. |
| `notRerun` | array, optional | In a `--last-failed` run narrowed by paths, a suite, tags or `--platform`: the tests of the previous run that did not pass and that this run did not rerun, each with `id`, `file`, `params`, `status`, `type` and, when set, `noDevice`. This run did not run them: they count in neither `totals` nor the exit code, and are not in `tests`, except that one skipped for `--platform` is also listed there, and counted in `totals`, as skipped. The next `--last-failed` still runs them. Absent when there are none. |
| `problems` | array | The run's problems: its own first, then each test's in suite order. Empty when there were none. |
| `budget` | object | The run's spend against its cost limit. In every file `apollo-run run` writes; the schema marks it optional for other writers. |

### `totals`

All are whole numbers, 0 or more.

| Field | What |
| --- | --- |
| `tests` | Every test listed in `tests`: `passed` + `failed` + `errors` + `skipped`. |
| `passed` | Tests that passed, the flaky ones included. |
| `flaky` | Of the passed tests, those that failed first and passed on a retry. |
| `failed` | Tests with status `failed`. |
| `errors` | Tests with status `error`. |
| `skipped` | Tests with status `skipped`: those the run did not start (they make the exit code 4), the `notFinished` ones and the `platformSkipped` ones. |
| `platformSkipped` | Of the skipped tests, those skipped for their platform, the run's or one with no connected device. They change the exit code only with `--fail-on-no-device`, and then only those with no connected device. |
| `notFinished` | Of the skipped tests, those with type `not-finished`: without a result yet when the file was written. 0 once `state` is `done`. Added with `state`; absent from a file of an older apollo-run. |

### `tests[]`

One entry per test, or per params row of a test with `params`.

| Field | Type | What |
| --- | --- | --- |
| `id` | string | The test id: the test file's path under the tests dir without its extension, with `[n]` appended for row n of a test with `params` (`checkout[0]`). |
| `name` | string | The id, followed by the params row as ` [key=value, ...]` when there is one. The JUnit testcase name. |
| `file` | string or null | The test file, relative to the workspace root, with `/` separators. |
| `params` | object or null | The params row this case ran with (string values); null for a test without `params`. |
| `status` | string | `passed`; `flaky` (failed, then passed on a retry: counted as passed unless the run was `--strict`); `failed` (a verdict against the test or the app); `error` (no verdict: a limit, a cancel, a device, driver or model problem); `skipped` (it did not run). |
| `type` | string or null | What decided the status; see the table below. Null for `passed` and `flaky`. |
| `reason` | string or null | Why the test was stopped before its verdict, or beside it: `timeout` (its time limit), `budget` (a cost or action limit: see `budgetScope`), `setup` (a setup step did not pass), `cancelled` (the run was cancelled), `infra` (it could not run: no device, an install or sink failure). Null when nothing stopped it, and for a skipped test. |
| `budgetScope` | string or null | For reason `budget`, the limit that was hit: `test` (the test's cost limit), `actions` (its action limit) or `run` (the run's cost limit). |
| `message` | string or null | The result in a sentence: the verdict's reason, the error, or why the test did not run. |
| `durationMs` | number or null | The test's time in milliseconds, every attempt included. Null for a skipped test. |
| `costUsd` | number or null | The test's model spend in USD: every attempt, teardown included. Null for a skipped test. |
| `retriedCostUsd` | number or null | The part of `costUsd` spent by the attempts other than the reported one; 0 when the test was not retried. Null for a skipped test. |
| `attempts` | integer or null | How many attempts ran: 1 unless the test was retried. Null for a skipped test. |
| `cache` | object or null | The test's replay-cache counts over every attempt; null when it did not read the cache. |
| `artifacts` | array of strings | The files the test left, every attempt's in order: `events.jsonl`, screenshots, video, `network.har`. Paths are relative to the directory the run was started in. |
| `flakyFailures` | array of strings | The messages of the attempts before the reported one, oldest first: for a `flaky` test the failures it recovered from, for a `failed` one its earlier failures. Empty when not retried. |
| `noDevice` | boolean | `true` for a test skipped because no usable device of its platform was connected (`--last-failed` runs it again); absent otherwise. |

`type` by status:

| Status | `type` |
| --- | --- |
| `failed` | `assertion` (an `assert:` did not hold), `stuck`, `verifier`, `max-actions`, or `step` (the agent's verdict on a step). |
| `error` | The `reason` (`timeout`, `budget`, `setup`, `cancelled`, `infra`), else `assertion` (an assert could not be evaluated) or `error`. |
| `skipped` | `budget`, `cancelled` or `aborted` (the run stopped before the test started), `not-finished` (the run was still going when the file was written, so only while `state` is `running`; `message` says whether the test was running or had not started), or `platform` (skipped for its platform: the run's excludes it, or no usable device of it is connected; `message` says why). |

### `cache`

Replay-cache counts of action steps; whole numbers, 0 or more.

| Field | What |
| --- | --- |
| `hits` | Action steps replayed from the cache. They take no model call, except the one look at a step that asks to check something. |
| `misses` | Action steps that ran live. |
| `healQueued` | Of the misses, steps queued to self-heal: to be stored in the cache again. |
| `healed` | Of the queued steps, those the write after the test stored. |

### `timings`

Time per action phase, keyed by phase: `plan`, `ground` (model grounding), `validate`, `perform`, `settle` (waiting for a still screen, then observing it) and `verify`. A phase that never ran is left out.

| Field | What |
| --- | --- |
| `count` | How many times the phase ran. |
| `totalMs` | Its wall-clock time in ms, summed. |
| `maxMs` | Its longest run in ms. |
| `capped` | `settle` only: settles that hit their cap with the screen still changing. |
| `waitedMs` | `settle` only: of `totalMs`, the time spent waiting for a still screen (the rest is the observation). |

### `problems[]`

A problem of the run that is not one test's result.

| Field | Type | What |
| --- | --- | --- |
| `kind` | string | `spec` (a test, flow, suite or env file, or a selection that leaves no test), `config` (a models, limits or allow config, or a run setting), `no-device`, `device` (a release, reset or install), `sink` (a test's artifacts), `reports`, `network` (a test's capture) or `retry` (a retry that ended in an error, so the earlier failed result stands). |
| `testId` | string or null | The test it happened in; null for a problem of the run. |
| `message` | string | The problem in a sentence. |
| `warning` | boolean | `true`: the run recovered (a device set aside after its reset failed), and the exit code did not change for it. `false`: it is counted in the exit code. |

### `budget`

| Field | Type | What |
| --- | --- | --- |
| `costUsd` | number | What the run's meter charged, in USD, teardown and every attempt included. |
| `limitUsd` | number or null | The run's cost limit in USD (`--max-run-cost-usd`, default 20); null when it has none. |
| `exceeded` | boolean | Whether the run reached its cost limit. |
| `actionsUsed` | integer | Device actions of all tests, teardown and every attempt included. |

## The schema

The format has a JSON Schema (draft 2020-12), with the descriptions above on every field:

- in the repository: [`packages/runner/schemas/summary.v2.schema.json`](../packages/runner/schemas/summary.v2.schema.json);
- in the npm package: `schemas/summary.v2.schema.json`, so
  `node_modules/apollo-run/schemas/summary.v2.schema.json` after `npm install apollo-run`.

Any draft 2020-12 validator reads it. With [Ajv](https://ajv.js.org) (`npm install ajv ajv-formats`):

```js
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';

const ajv = new Ajv2020();
addFormats(ajv);
const validate = ajv.compile(JSON.parse(readFileSync('node_modules/apollo-run/schemas/summary.v2.schema.json', 'utf8')));
const summary = JSON.parse(readFileSync('artifacts/summary.json', 'utf8'));
if (!validate(summary)) throw new Error(JSON.stringify(validate.errors));
```

The schema, the runner's TypeScript types and this page's field lists come from one model
(`packages/runner/src/summary-schema.ts`). Tests fail when the checked-in schema is not what the
model generates, and validate the summaries the runner produces against the file.

The documents the CLI prints with `--json` have schemas in the same two places
(`run-result.v1.schema.json`, `run-plan.v1.schema.json`, `cli-error.v1.schema.json`):
[machine-readable-output.md](machine-readable-output.md).

`summary.json` has no `$schema` key. `schemaVersion` already names the schema
(`summary.v<schemaVersion>.schema.json`), and a `$schema` value would be a URL frozen into every
report ever written, with no address the project controls to keep it valid.

## Compatibility

Read `schemaVersion` first. For a given `schemaVersion`:

**May change in any release, without a new version** (additions):

- a new field, at any level. Ignore fields you do not know: the schema does not forbid them, so a
  newer file still validates against an older copy of the schema;
- a new value of a field the schema types as a plain string: `type`, `reason`, `budgetScope` and a
  problem's `kind`. Treat a value you do not know as "other";
- wording of `message` and `flakyFailures` texts. They are for people: do not parse them.

**Only with a new `schemaVersion`** (anything that can break a reader):

- removing or renaming a field, or changing its type or what it means;
- a field that was always present becoming optional or nullable;
- changing a closed set, which the schema lists as an `enum`: `status`, `outcome`, `exitCode`.

A new version gets a new schema file beside the old one (`summary.v3.schema.json`), and the release
notes say what changed. Version 1 (apollo-run 0.1) had no `outcome` or `exitCode`, and no schema.

Added to version 2 since it was first published, each as an addition under the rule above:

- `suite` and `flows`, what the run's suite and flows call themselves; `suiteName` is unchanged.

- `state`, `totals.notFinished` and the `type` value `not-finished`, when `summary.json` began to
  be written while a run goes. A test without a result yet is `skipped`, as "it did not run, and
  `type` says why" is what `skipped` already meant; a reader that does not know `state` reads a
  file of a run in progress as a run with skipped tests and no `outcome`. The schema marks `state`
  and `totals.notFinished` optional, so a file written before them still validates.

## The doctor report

`apollo-run doctor --json`, and the MCP server's `diagnose_setup` tool, return a report that follows the
same rule: `schemaVersion` is its first key, `1` for the current shape (`checks`, `ok`, `counts`;
`diagnose_setup` adds `next`). New fields and new checks keep the version.

## What the CLI prints

`summary.json` is a file every run writes. What `apollo-run run --json`, `run --dry-run --json`,
`list --json`, `devices --json` and `doctor --json` print on stdout, and the error codes, are on
their own page: [machine-readable-output.md](machine-readable-output.md). The result of
`run --json` is the short form of this file: the outcome, the totals, only the tests that did not
pass, and the problems with a stable `code` each (a problem here has a `kind`, which is coarser).
