# @appolo/report-web

Local report viewer for an `appolo run` artifacts dir: the runs it holds, each run's tests, and a
test's step timeline with screenshots. Requirements: `openspec/changes/add-report-web`.

```ts
import { serveReport } from '@appolo/report-web';

const report = await serveReport({ dir: 'artifacts', port: 0 }); // host defaults to 127.0.0.1
console.log(report.url); // http://127.0.0.1:<port>/?token=...
// ...
await report.close();
```

## What it reads

- `summary.json` (`runSummaryJson` in `@appolo/runner`) at the top of `dir`, and in each direct
  subdirectory whose name is a valid run id, so several runs can be kept side by side.
- `tests/<id>/events.jsonl` and, for a retried test, `attempts/<n>/<id>/events.jsonl` (the CLI
  sink), found through the test's `artifacts` in the summary, and the `screenshot-NNNN.png` files
  next to each. A retried test gets one tab per attempt (at most 11: the first run and
  `MAX_RETRIES` retries; higher attempt numbers are ignored); it opens on the attempt the
  summary's result comes from (the last one whose `result` line has the summary's status, else the
  last).
  When an events file cannot be loaded, the test view says so and still shows the test's result.

## Verdict, cost and cache

- **Decided by**: what settled each test's status, from summary.json's `type`, `reason` and
  `budgetScope` (`testVerdict`): an assertion, the pro verifier, the step's own verdict (with its
  cause: stuck, the step's action cap, a setup step, a model or device error), a budget stop
  (timeout, cost or action limit, run cancel) or infrastructure. The shown attempt gets the same
  from its `result` line, and each step from its events: its assert, a `verify` event, a replay
  with no model call, or the budget stop that ended the attempt (on the main sequence's step it
  cut short, never on a teardown step, which runs under its own budget).
- **Cost**: per run against the run's limit (`budget`), per test over every attempt with the other
  attempts' share (`retriedCostUsd`), per shown attempt with teardown and model roles apart, and
  per step (step-end `meteredCostUsd`, tokens, planner and verifier calls and their model ids).
- **Replay cache**: per run and test (`cache` in summary.json: replayed, live, healed) and per step
  from its `replay` events: a Replayed, Live, Partly replayed or Healed badge, the miss reason, and
  each action replayed from the cache (`source: 'cache'`) marked.

Every field is checked before use; one an older summary.json lacks shows as `NA` or is left out,
never guessed.

## Multi-device tests and shared memory

- **Device role**: each step of a multi-device test shows the role it ran on (`device` on its
  `step-start` and `step-end` events; a role that is not a valid role name, or is longer than
  256 characters, is left out: role names have no length cap, the bound only keeps one name from
  filling a row).
- **`remember` steps** show their kind, their text (`remember <key>: text of <selector>`, the
  selector as written, with `${memory.x}` placeholders) and their key, never the value read: it may
  be a secret. The runner's message for such a step can quote the value (its selector with earlier
  values filled in, the text of the elements an ambiguous selector matched, a reading not yet
  confirmed), so the report shows fixed text instead (`remembered code`, `could not remember code:
  no element matched`), and does the same for the part of a test or attempt message that quotes a
  failed remember step. A remember step whose text is not in that form shows as `remember`.
- The hiding fails closed. The runner scrubs secret values out of its messages, a value inside a
  memory key too (secret `admin`, key `admin_pin`: `(remember ${secrets.USER}_pin: text of ...)`);
  a test or attempt message that quotes a remember step in a form the viewer cannot read (any of
  `(remember `, `: text of `, `): remember `) keeps only its text up to the quoted step and then
  says `could not remember a value`, with no reason. A runner message longer than 64 KiB, or one
  that cannot be read, gets no reason either.
- A value a later step uses (`${memory.x}` in its goal or assertion) is not hidden: the text the
  agent typed, its reasoning and an assertion's message can hold it, as they can any other text.
- The hiding happens in the viewer only. The runner's own files (`summary.json`, `events.jsonl`)
  still hold the value, and the viewer serves them as they are under `/files/`. Keeping it out of
  those files is a runner change, tracked as `appolo-ins.5`.

## Layout

- `static/`: `index.html` and `report.css` (not built).
- `src/app/`: the browser modules, compiled by `tsc` to `dist/app/` and loaded as ES modules
  (no framework, no bundler). `model.ts` is pure and shared with Node; `views.ts` builds DOM nodes
  and puts every value from the artifacts in a text node; `main.ts` routes on `location.hash`.
- `src/server.ts`: `serveReport`.

## Security

Loopback only, per-session token (`@appolo/security` `createLocalAuth`), GET and HEAD only. Files
are served from `dir` only, through `openInside` (no `..`, encoded or not, no symlink out of the
dir, no directory listings), and only with an allowlisted type: never HTML, SVG or scripts. Files
are opened non-blocking, so a FIFO is refused instead of hanging the request, and exactly the size
they had when the response started is sent: a file that grows meanwhile sends no extra bytes, and
one that shrinks closes the connection. Every response carries a Content-Security-Policy that
allows same-origin scripts, styles and images only and requires Trusted Types for script and HTML
sinks; the page has no inline script or style.

## Not yet

Live progress over SSE (appolo-gqi.3), video and the seek fix (appolo-gqi.4), and
`appolo report serve` in the CLI.
