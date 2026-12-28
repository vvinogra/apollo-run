# @apollo-run/report-web

Local report viewer for an `apollo-run run` artifacts dir: the runs it holds, each run's tests, and a
test's step timeline with screenshots and, when the run was recorded (`apollo-run run --record-video`),
its video in step with the steps. Requirements: `openspec/specs/report-web/spec.md`.

```ts
import { serveReport } from '@apollo-run/report-web';

const report = await serveReport({ dir: 'artifacts', port: 0 }); // host defaults to 127.0.0.1
console.log(report.url); // http://127.0.0.1:<port>/?token=...
// ...
await report.close();
```

From the command line, `apollo-run report [dir]` serves `./artifacts` (or `dir`) until Ctrl-C and
prints the URL to open.

## What it reads

- `summary.json` (`runSummaryJson` in `@apollo-run/runner`) at the top of `dir`, and in each direct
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

A run that has a `tests/` dir but no summary.json yet is in progress: the CLI sink appends to each
attempt's events.jsonl a line at a time. So is one whose summary.json says `"state": "running"`:
`apollo-run run` writes that while its run goes (what is known so far, rewritten after each test),
and the viewer treats it as a summary.json that is not there yet (`isRunningSummary`), in the run
list, in `/api/progress` and when the page loads a run. The final summary.json (`"state": "done"`,
or no `state` from an older apollo-run) is the one that ends a run. Such a run is listed first, as **Running**, with the number of tests started so far
(its suite name, start time, totals and cost are not known yet and are not guessed). Its run and
test views update in place, without a reload, keeping the selected step and screenshot; a test
view with no step chosen follows the step that is running. A small **Live** marker shows the
stream's state. When summary.json appears the page switches to the finished run and stops
following it.

A run killed before it wrote its final summary.json would look in progress forever: once none of its
events.jsonl (nor its `tests/` dir) has changed for 10 minutes (`live.unfinishedAfterMs`), it is
listed and shown as **Unfinished**, not live, and the page stops following it. Written to again,
it is in progress again: a page showing it asks `/api/progress` again every minute while its tab
is visible (and at once when the tab is shown again), and follows the run again once it is.

- `GET /api/progress?run=<id>`: the run's tests and, per attempt, how many step-end lines its
  events.jsonl has, the last one's status and the result line's status once written (`complete`
  when summary.json is there, `unfinished` as above). The run goes in the query because the root
  run's `.` would be normalised out of a path.
- `GET /api/events?run=<id>`: the same as server-sent events. A stream starts with the whole
  state, then sends `run-updated` (`{ complete, unfinished }`, when summary.json appears or
  changes, or the run stops or starts writing again) and
  `test-progress` (`{ testId, attempt, steps, lastStatus, result }`, when an attempt's events.jsonl
  gets new lines). The page re-fetches what an event names through the usual routes.
- The server polls each followed run (one watcher per run, shared by its streams and by
  `/api/progress`; `fs.stat`-level checks every 500 ms, or twice as long as the last look took when
  that is longer) and reads only the bytes appended since its last look, through the same
  no-follow, non-blocking opens as `/files/`. A look lstats each known events.jsonl under its dir's
  real path (resolved once) and opens only those whose size, mtime or inode changed; it walks the
  run's dirs for new tests only when the run's dir, `tests/` or `attempts/` changed, a known file
  is gone, or every 4th look (a test whose dir is deeper down is found then). Nothing of a line is
  kept between looks: one without its newline yet is read again, from its start, at the next look;
  a longer one than 4 MiB is skipped, and a file stops being counted after 256 MiB. A file
  replaced, shrunk or emptied and written again in place (its first 4 KiB differ) is counted again
  from the start. One file that cannot be read does not hold back the others' changes, and
  attempts no longer on disk are dropped. The page likewise leaves out the unterminated last line
  of an events.jsonl it fetches while the run is in progress (`parseJsonl(text, { partial: true })`).
- A run's dir is looked at once at a time: a stream that joins, or a `/api/progress` request that
  comes, while a look is running waits for that look instead of starting another, and a watcher
  whose last stream left during a look is removed by that look (a stream that comes back meanwhile
  keeps it). At most 4 dirs are looked at at once over all runs (`live.maxPolls`); the others wait,
  and `/api/progress` answers 503 when 32 looks wait already. A look nobody waits for any more
  (its streams left while it waited) is not made, and one that takes longer than 10 s gives its
  slot back and counts as failed: the run is not looked at again until it ends, its streams then
  get the whole state again, and `/api/progress` answers 503 for a run no look has succeeded for.
- `/api/runs` reuses what it found for each run: a summary.json is read again only when its inode,
  size or mtime changed, and a run without one is walked again when its dir, `tests/` or
  `attempts/` changed, else at most every 30 s (lines appended to an events.jsonl change no dir, so
  its test count and whether it is unfinished can be that much behind). Requests that come while
  the dir is being listed share that listing.
- Limits (`serveReport({ live: { pollMs, heartbeatMs, maxClients, maxPolls, unfinishedAfterMs } })`):
  16 streams at once over all runs (one more gets 503 with `Retry-After`), a heartbeat comment
  every 15 s, a stream closed when its client stops reading (1 MiB queued). Streams end when the
  client goes away or `close()` is called; the watchers stop with their last stream, and their
  timers are unref'd, so they never keep a process alive.
- The page (`src/app/live-feed.ts`) holds a stream only while its tab is visible: browsers open
  six connections per host over HTTP/1.1, and a stream in every open tab would leave the viewer's
  other requests waiting. A tab shown again opens its stream and reloads its page. Where Web Locks
  and BroadcastChannel are there, one visible tab per run holds the stream and passes its events
  on to the others; it keeps the latest event of the run and of each attempt and hands them to a
  tab that starts following, whose page may have loaded before it could hear them. A stream the
  server refused or closed is opened again after 5 s, then 10, 20, up to 60 s, unless
  `/api/progress` answers 4xx (the run or the session is gone): then the page stops following and
  says why, until a later load finds the run again.
- A page the server cannot answer for now (503, or not reachable) is loaded again after 2 s, then
  4, 8, up to 30 s: a first load says so meanwhile, a page already shown keeps what it shows.
- A run written into a dir that still holds an older summary.json shows that summary until the new
  run's replaces it: for `apollo-run run`, when its first test asks for a device. From then on the
  run is shown as in progress, from the events.jsonl files in the dir. Those of tests the new run
  has not started yet (or will not run, with `--last-failed` or a narrower selection) are still the
  earlier run's, and are shown as that test's progress until the final summary.json is there.
- The live test view reads an attempt's events.jsonl whole once, then only what was appended
  (`src/app/events-tail.ts`): a `Range` from the start of the last complete line it read, which
  must come back byte for byte. A 416, or a range that does not start with that line (the file
  was replaced, or cut and written again, even with a newline at the same place), makes it read
  the file whole again, as does a server that answers 200. A run that stopped writing (unfinished)
  drops its tails, so a run written into the same dir later is read whole.

## Verdict, cost and cache

- **Decided by**: what settled each test's status, from summary.json's `type`, `reason` and
  `budgetScope` (`testVerdict`): an assertion, the pro verifier, the step's own verdict (with its
  cause: stuck, the step's action cap, a setup step, a model or device error), a budget stop
  (timeout, cost or action limit, run cancel), infrastructure, or the platform filter (a test whose
  `platforms:` exclude the run's platform, or whose one platform has no usable device connected on a
  run with no platform, type `platform`: listed as not executed with its reason,
  counted in `totals.platformSkipped`, and never what makes a run an error). The shown attempt gets the same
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

## Video

`apollo-run run --record-video` records each attempt's screen, from before its first step to after its
teardown, as `video.mp4` next to its events.jsonl (`video-<role>.mp4` per role of a multi-device
test). Its `video` event gives the file, `startRequestedAt` (just before the recorder was asked to
start), `startedAt` (when its start answered) and `stopRequestedAt` (just before it was asked to
stop); each `step-start` gives `at`, the time the step started, on the same clock. The test view
then shows the video instead of the screenshot:

- **Where a step is in the video**: the video's first frame is taken to be at `stopRequestedAt`
  less the video's duration, once the browser knows it (`loadedmetadata`), when that lies between
  `startRequestedAt` and `startedAt` + 2 s (`videoStartAt`): a recorder's start answers after a
  300 ms startup check, and scrcpy's first frame comes up to about a second after launch, so
  after it. Outside that window (a video cut short), without a finite duration, or from an older
  runner without those times, it is `startedAt`.
- **Seek to the step**: selecting a step seeks the video to the step's `at` less that start, plus
  0.05 s (a seek to the exact start can land on the frame before, or before the first keyframe),
  kept within `[0, duration - 0.05]` (`seekTarget`). A multi-device step shows its role's video;
  a role without one shows its own "No recording" note, never another role's video.
- **No black frame on seek**: the step's screenshot (its first, else the last one
  before it) stays over the video until the seek has a decoded frame:
  `requestVideoFrameCallback` where the browser has it (or 1.5 s after `seeked` when the video has
  data for its position but reports no frame), else `canplay` (or data already there) plus 150 ms.
  Playing the video removes it too. The overlay lets clicks through to the video's controls.
- **The step being played**: as the video plays or is moved (`timeupdate`), the step that started
  last at or before its position is marked in the list (`is-playing`), apart from the selected one.
- The video is loaded with `preload="metadata"` from `/files/` (byte ranges, so seeking does not
  download the whole file; CSP `media-src 'self'`). A refresh after live events that shows the same
  video from the same step keeps the player, so a playing video is not cut off.
- Choosing a screenshot (its thumbnail) shows that screenshot, with a link back to the video.
- A recording the CLI left out because a secret may have been on screen (`{ omitted: 'secret' }`)
  or because a screenshot of the attempt showed a remembered value (`{ omitted: 'memory' }`), one
  it could not keep (`{ omitted: 'error' }`), one not made because the test uses secrets, or
  one that did not start or stop cleanly (a `recording` event: a real iOS device, scrcpy missing),
  is said so under the screenshots. Runs recorded by an older runner have no step times: the video
  then plays from its start.
- A recording not kept yet is a dot-file (`.video.mp4.part`): `/files/` never serves it.
- Only `video.mp4` and `video-<role>.mp4` (the role checked as for steps) next to the attempt's
  events.jsonl are played.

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
- The runner masks remembered values in its own files too (`appolo-ins.5`), and when an attempt
  finishes it rewrites its `events.jsonl` with every value masked, also in the events written
  before the value was read, leaving out each screenshot whose screen showed it as text
  (`appolo-gqi.6`; the event's screenshot is `{ omitted: 'memory' }`, shown like one left out for a
  secret), and its video (`{ omitted: 'memory' }`). Once a test's attempts end, an earlier
  attempt is masked again with the values the later ones remembered (an attempt that failed
  before its `remember` step while the code was on screen), so the attempt tabs read clean files
  too. An attempt whose process exited before it finished, or an older runner's files, can still
  hold the value, and the viewer serves the files as they are under `/files/`.

## Layout

- `static/`: `index.html` and `report.css` (not built).
- `src/app/`: the browser modules, compiled by `tsc` to `dist/app/` and loaded as ES modules
  (no framework, no bundler). `model.ts` is pure and shared with Node; `views.ts` builds DOM nodes
  and puts every value from the artifacts in a text node; `main.ts` routes on `location.hash`;
  `live-feed.ts` follows a run's event stream, `events-tail.ts` fetches what an events.jsonl being
  written gained, `refresh-controller.ts` decides when a view is loaded again and `video-sync.ts`
  seeks the video and marks the step being played (all without the DOM, so they are tested in Node
  with fakes).
- `src/server.ts`: `serveReport`; `src/runs.ts`: the runs in a dir and the attempts found on disk;
  `src/live.ts`: the progress reader and the event streams.

## Security

Loopback only, per-session token (`@apollo-run/security` `createLocalAuth`), GET and HEAD only. The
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
allows same-origin scripts, styles, images and media only and requires Trusted Types for script and
HTML sinks; the page has no inline script or style.

`/files/` answers one byte range per GET, so a browser can seek in a recording: `Range:
bytes=a-b`, `bytes=a-` or `bytes=-n` gets 206 with `Content-Range` and the range's exact
`Content-Length` (`b` past the end is cut to it), checked against the size of the file as opened
and sent with the same guarantees as a whole file. A range that starts at or past the end, or
`bytes=-0`, gets 416 with `Content-Range: bytes */<size>`. Several ranges, another unit, a malformed
or invalid range (`b` < `a`), a request with `If-Range` (there is no ETag to match) and HEAD get
the whole file (200). Every 200 and 206 says `Accept-Ranges: bytes`.

## Tests

- `npm test -w @apollo-run/report-web`: the model, views, live feed and video sync in Node with fakes
  (no DOM), and the server over HTTP. `src/report-web-spec.test.ts` maps every scenario of the
  report-web spec to the tests that cover it and fails when one is missing or renamed.
- `npm run test:e2e-report` (after `npm run build`; `npm test` runs it too): the viewer in headless
  Chromium through Playwright (`scripts/e2e/report-web.test.mjs`). It runs `apollo-run run` on fake
  devices with scripted models into a temp artifacts dir, serves it with `serveReport` and drives
  the page: run list to timeline, a step's screenshot, verdict source, cost and cache, a failed
  test, remembered values and secrets in no page or response, the session token, a recording that
  seeks per step (byte ranges, the screenshot over it until seeked, the step played marked), and a
  run in progress that gains a step without a reload. Playwright is a devDependency; get its
  browser once with `npx playwright install --only-shell chromium`. Without it the tests are
  skipped with the reason, and the video test also needs `ffmpeg` with libx264 on PATH (it makes
  the recording). CI installs both and sets `APOLLO_E2E_REQUIRE_BROWSER`, which makes a missing
  piece a failure. `APOLLO_E2E_SHOTS=<dir>` saves a screenshot of each page checked there, for
  debugging; they are not committed.

## Not yet

Live updates of the run list itself, and `apollo-run report serve` in the CLI.
