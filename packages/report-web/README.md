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

Verdict source, cost and cache fields (appolo-gqi.2), live progress over SSE (appolo-gqi.3), video
and the seek fix (appolo-gqi.4), and `appolo report serve` in the CLI.
