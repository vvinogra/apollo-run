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
  sink), found through the test's `artifacts` in the summary (or on disk while the run is in
  progress, see Live progress), and the `screenshot-NNNN.png` files
  next to each. A retried test gets one tab per attempt (at most 11: the first run and
  `MAX_RETRIES` retries; higher attempt numbers are ignored); it opens on the attempt the
  summary's result comes from (the last one whose `result` line has the summary's status, else the
  last).
  When an events file cannot be loaded, the test view says so and still shows the test's result.

## Live progress

A run that has a `tests/` dir but no summary.json yet is in progress: the runner writes
summary.json only when the run ends, while the CLI sink appends to each attempt's events.jsonl a
line at a time. Such a run is listed first, as **Running**, with the number of tests started so far
(its suite name, start time, totals and cost are not known yet and are not guessed). Its run and
test views update in place, without a reload, keeping the selected step and screenshot; a test
view with no step chosen follows the step that is running. A small **Live** marker shows the
stream's state. When summary.json appears the page switches to the finished run and stops
following it.

- `GET /api/progress?run=<id>`: the run's tests and, per attempt, how many step-end lines its
  events.jsonl has, the last one's status and the result line's status once written (`complete`
  when summary.json is there). The run goes in the query because the root run's `.` would be
  normalised out of a path.
- `GET /api/events?run=<id>`: the same as server-sent events. A stream starts with the whole
  state, then sends `run-updated` (`{ complete }`, when summary.json appears or changes) and
  `test-progress` (`{ testId, attempt, steps, lastStatus, result }`, when an attempt's events.jsonl
  gets new lines). The page re-fetches what an event names through the usual routes.
- The server polls each followed run (one watcher per run, shared by its streams; `fs.stat`-level
  checks every 500 ms) and reads only the bytes appended since its last look, through the same
  no-follow, non-blocking opens as `/files/`; a line without its newline yet waits for the next
  look, a longer one than 4 MiB is skipped, and a file stops being counted after 256 MiB. The page
  likewise leaves out the unterminated last line of an events.jsonl it fetches while the run is in
  progress (`parseJsonl(text, { partial: true })`).
- Limits (`serveReport({ live: { pollMs, heartbeatMs, maxClients } })`): 16 streams at once over
  all runs (one more gets 503 with `Retry-After`, and the page tries again later), a heartbeat
  comment every 15 s, a stream closed when its client stops reading. Streams end when the client
  goes away or `close()` is called; the watchers stop with their last stream, and their timers are
  unref'd, so they never keep a process alive.
- A run killed before it wrote summary.json stays listed as in progress. A run written into a dir
  that still holds an older summary.json shows that summary until the new one replaces it.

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
- `src/server.ts`: `serveReport`; `src/runs.ts`: the runs in a dir and the attempts found on disk;
  `src/live.ts`: the progress reader and the event streams.

## Security

Loopback only, per-session token (`@appolo/security` `createLocalAuth`), GET and HEAD only. The
event stream is authenticated like every other route: EventSource cannot set headers, so the page
relies on the session cookie the token was exchanged for (same origin), and the token never goes in
a stream URL; API clients send `Authorization: Bearer`. Its run id is checked like `/api/runs`
finds runs (the root run or a direct subdirectory that is a valid run id and not a symlink), and
its events carry ids, numbers and status codes only, never file contents. Files
are served from `dir` only, through `openInside` (no `..`, encoded or not, no symlink out of the
dir, no directory listings), and only with an allowlisted type: never HTML, SVG or scripts. Files
are opened non-blocking, so a FIFO is refused instead of hanging the request, and exactly the size
they had when the response started is sent: a file that grows meanwhile sends no extra bytes, and
one that shrinks closes the connection. Every response carries a Content-Security-Policy that
allows same-origin scripts, styles and images only and requires Trusted Types for script and HTML
sinks; the page has no inline script or style.

## Not yet

Video and the seek fix (appolo-gqi.4), live updates of the run list itself, and
`appolo report serve` in the CLI.
