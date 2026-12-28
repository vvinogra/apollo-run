// Scenario coverage for the report-web spec (openspec/specs/report-web/spec.md; the change
// add-report-web is archived). Every scenario of the spec maps to
// the tests that prove it, as `<path from the repo root> > <test name>`, the name being the test's
// first argument as written (a template literal's `${...}` included). Scenarios are listed under
// their requirement. The test at the end of this file checks the map: every scenario is listed, in
// spec order, nothing else is, and every named test is declared (`test(` or `it(` with exactly that
// name) in its file. The browser tests (headless Chromium against serveReport on runs `apollo-run run`
// wrote) are in scripts/e2e/report-web.test.mjs.
//
// Requirement: Report viewer
// Scenario: Open a failed test
//   packages/report-web/src/views.test.ts > test view opens the failing step by default; an omitted screenshot is not shown
//   scripts/e2e/report-web.test.mjs > report-web e2e: a failed test opens on the step that failed, said to be decided by an assertion; remembered values and secrets appear in no page and no response
// Scenario: Open a retried test
//   packages/report-web/src/model.test.ts > findReportedAttempt: the last attempt whose result matches the summary, loading from the last back
//   packages/report-web/src/views.test.ts > test view of a retried test: one tab per attempt, links stay on the shown attempt
// Scenario: Screen text with markup
//   packages/report-web/src/model.test.ts > buildTimeline groups events by step, keeps text as data
//   packages/report-web/src/views.test.ts > test view: step timeline, selected step and its screenshots
//   scripts/e2e/report-web.test.mjs > report-web e2e: run list → run → test → timeline; a step shows its screenshot, verdict source, cost and cache hit
// Requirement: Verdict, cost and cache
// Scenario: Assertion failure
//   packages/report-web/src/model.test.ts > testVerdict names what decided each status the runner reports
//   scripts/e2e/report-web.test.mjs > report-web e2e: a failed test opens on the step that failed, said to be decided by an assertion; remembered values and secrets appear in no page and no response
// Scenario: Skipped for the platform
//   packages/report-web/src/model.test.ts > a test skipped for the platform: read with its reason, decided by the platform filter, and no error outcome unless nothing else ran
//   packages/report-web/src/views.test.ts > a test skipped for the platform: listed with its reason, decided by the platform filter; counted apart in the run and the run list
// Scenario: Replayed step
//   packages/report-web/src/model.test.ts > buildTimeline: replayed, live and healed steps, their cost, models and verdicts
//   scripts/e2e/report-web.test.mjs > report-web e2e: run list → run → test → timeline; a step shows its screenshot, verdict source, cost and cache hit
// Scenario: Older summary
//   packages/report-web/src/model.test.ts > parseSummary: an older summary without cost, budget, cache or attempts still reads, with nulls
//   packages/report-web/src/views.test.ts > run view of an older summary: no cost or cache cards it cannot fill
// Requirement: Device roles and remembered values
// Scenario: Step on another device
//   packages/report-web/src/views.test.ts > test view of a multi-device test: each step\'s role; remember steps by key, never their value
//   packages/report-web/src/model.test.ts > the runner\'s own events for a multi-device test with memory: roles and keys shown, values never
// Scenario: Remembered value
//   packages/report-web/src/model.test.ts > the runner\'s own events for a multi-device test with memory: roles and keys shown, values never
//   packages/report-web/src/views.test.ts > test view of a multi-device test: each step\'s role; remember steps by key, never their value
//   scripts/e2e/report-web.test.mjs > report-web e2e: a failed test opens on the step that failed, said to be decided by an assertion; remembered values and secrets appear in no page and no response
// Scenario: Secret inside a memory key
//   packages/report-web/src/model.test.ts > runTest with a secret inside a memory key: the vault scrubs the key, the viewer hides what the step read
//   packages/report-web/src/views.test.ts > a remember step quoted with a secret scrubbed out of its key: the run and test views show only fixed text after it
// Requirement: Local report server
// Scenario: Path traversal
//   packages/report-web/src/server.test.ts > path traversal: plain, encoded and through symlinks
//   packages/report-web/src/server-ranges.test.ts > a range of a symlink out of the dir, of a missing file and of a FIFO: 404
// Scenario: Directory
//   packages/report-web/src/server.test.ts > no directory listings and no active content from the dir
// Scenario: Seek in a recording
//   packages/report-web/src/server-ranges.test.ts > 206 for each range form: exact bytes, Content-Range and Content-Length
//   packages/report-web/src/server-ranges.test.ts > 416 with Content-Range: bytes */size for a range past the end or the last 0 bytes
//   scripts/e2e/report-web.test.mjs > report-web e2e: the video seeks to the selected or clicked step, the screenshot covers it until seeked, byte ranges are served, and the step played is marked
// Scenario: No token
//   packages/report-web/src/server.test.ts > every request needs the token and this server as Host
//   packages/report-web/src/live.test.ts > the live routes need the session: no token 401, a wrong one 401, another Host 403; the cookie works
//   scripts/e2e/report-web.test.mjs > report-web e2e: the session token is required: no cookie, no token or a wrong one gets 401 and nothing of the dir
// Requirement: Step and video sync
// Scenario: Click step 4
//   packages/report-web/src/video-sync.test.ts > VideoSync: seeks once the metadata is there, just after the step, and keeps the screenshot until a frame is presented
//   packages/report-web/src/views.test.ts > test view with a recording: the video from the selected step, its screen over it, each step\'s start in it
//   scripts/e2e/report-web.test.mjs > report-web e2e: the video seeks to the selected or clicked step, the screenshot covers it until seeked, byte ranges are served, and the step played is marked
// Scenario: Seek without a black frame
//   packages/report-web/src/video-sync.test.ts > VideoSync: seeks once the metadata is there, just after the step, and keeps the screenshot until a frame is presented
//   packages/report-web/src/video-sync.test.ts > VideoSync without requestVideoFrameCallback: canplay (or data already there), then a short delay
//   packages/report-web/src/video-sync.test.ts > VideoSync: a frame callback that never comes; playing; a seek of the user\'s own
//   scripts/e2e/report-web.test.mjs > report-web e2e: the video seeks to the selected or clicked step, the screenshot covers it until seeked, byte ranges are served, and the step played is marked
// Scenario: Playing
//   packages/report-web/src/video-sync.test.ts > VideoSync: the step being played follows timeupdate; announce reports it again; dispose lets go
//   scripts/e2e/report-web.test.mjs > report-web e2e: the video seeks to the selected or clicked step, the screenshot covers it until seeked, byte ranges are served, and the step played is marked
// Scenario: Device that cannot record
//   packages/runner/src/video.test.ts > a device that cannot record: a recording warning, and the same result as without recording
//   packages/cli/src/cli.test.ts > --record-video on a device that cannot record: one warning on stderr, the test passes as without it
//   packages/report-web/src/views.test.ts > test view: a recording left out, or one that failed, is said so; without a recording nothing changes
// Scenario: Step times from the video's end
//   packages/report-web/src/video-sync.test.ts > the video\'s start: its stop request less its duration, between the start request and 2 s after the start answered; else, or without a duration, the start
//   packages/report-web/src/video-sync.test.ts > VideoSync: the steps are placed from the video\'s duration once it is known: the stop request less the duration
//   scripts/e2e/report-web.test.mjs > report-web e2e: the video seeks to the selected or clicked step, the screenshot covers it until seeked, byte ranges are served, and the step played is marked
// Scenario: Video cut short
//   packages/report-web/src/video-sync.test.ts > the video\'s start: its stop request less its duration, between the start request and 2 s after the start answered; else, or without a duration, the start
// Requirement: Recordings keep no secret
// Scenario: Test that uses a secret
//   packages/runner/src/video.test.ts > a test that uses secrets is not recorded: one warning, nothing started
//   packages/cli/src/cli.test.ts > --record-video: a test that uses a secret is not recorded at all (a warning)
//   scripts/e2e/report-web.test.mjs > report-web e2e: a failed test opens on the step that failed, said to be decided by an assertion; remembered values and secrets appear in no page and no response
// Scenario: Exit before the video is kept
//   packages/cli/src/cli.test.ts > --record-video, then a second Ctrl-C${secret ? ' after a secret was on screen' : ''}: the process exits before the sink finishes; no video is left under a served name${secret ? ', nor any part file' : ', and the next run deletes the dot-file'}
//   packages/cli/src/cli.test.ts > jsonlSink: a video event is held until finish, then its dot-file is kept under the video name and listed
//   packages/report-web/src/server-ranges.test.ts > a recording not kept yet (a dot-file, `.video.mp4.part`) is never served, with or without a range
// Scenario: Secret seen while recording
//   packages/cli/src/cli.test.ts > jsonlSink: the first line that holds a secret deletes the attempt\'s part files at once, while they are recorded
//   packages/cli/src/cli.test.ts > --record-video: a secret value seen on screen (the test references none): the video is recorded but deleted at finish
//   packages/cli/src/cli.test.ts > --record-video, then a second Ctrl-C${secret ? ' after a secret was on screen' : ''}: the process exits before the sink finishes; no video is left under a served name${secret ? ', nor any part file' : ', and the next run deletes the dot-file'}
// Scenario: Remembered value on a recorded screen
//   packages/runner/src/saved-memory.test.ts > video: an attempt one of whose screenshots was withheld for a remembered value keeps no video; the event says omitted memory
//   packages/report-web/src/video-sync.test.ts > buildTimeline: only video files runTest names, each with its own role; omitted ones kept as omitted
//   packages/report-web/src/views.test.ts > test view: a recording left out, or one that failed, is said so; without a recording nothing changes
// Requirement: Live progress
// Scenario: Running test
//   packages/report-web/src/live.test.ts > a step that finishes reaches the stream within 2 seconds; the stream starts with the whole state
//   scripts/e2e/report-web.test.mjs > report-web e2e: a run in progress: a step written to events.jsonl shows within 2 s without a reload, and the finished run once summary.json is there
// Scenario: Run completes
//   packages/report-web/src/live.test.ts > summary.json written: run-updated says complete, and the run is no longer listed as in progress
//   scripts/e2e/report-web.test.mjs > report-web e2e: a run in progress: a step written to events.jsonl shows within 2 s without a reload, and the finished run once summary.json is there
// Scenario: Killed run
//   packages/report-web/src/live.test.ts > a run whose events stopped changing 10 minutes ago is unfinished, not in progress; written to again, it is live again
//   packages/report-web/src/views.test.ts > an unfinished run (no events for a while, no summary.json): listed, shown and its tests as unfinished, never as live
// Scenario: Unfinished run written to again
//   packages/report-web/src/refresh-controller.test.ts > an unfinished run is asked about again every RECHECK_MS while the tab is visible, at once when it is shown again, and no more once the view moves on
//   packages/report-web/src/live.test.ts > a run whose events stopped changing 10 minutes ago is unfinished, not in progress; written to again, it is live again
// Scenario: A summary of a run still going
//   packages/report-web/src/live.test.ts > a summary.json written while the run goes (state: running) is not its result: the run stays in progress until the final one
// Scenario: A killed run that left its summary
//   packages/report-web/src/live.test.ts > a summary.json written while the run goes (state: running) is not its result: the run stays in progress until the final one
// Requirement: Live stream limits
// Scenario: Stream limit
//   packages/report-web/src/live.test.ts > at most maxClients streams: one more gets 503 until one closes
//   packages/report-web/src/live-hub.test.ts > one more stream than maxClients is answered 503; close() ends the streams and refuses progress
// Scenario: Hidden tab
//   packages/report-web/src/live-feed.test.ts > a hidden tab holds no stream; shown again, it opens one and reloads the page
// Requirement: Report command
// Scenario: Open the last run
//   packages/cli/src/report-command.test.ts > report serves ./artifacts by default, prints the URL, and stops on Ctrl-C
// Scenario: No run yet
//   packages/cli/src/report-command.test.ts > report without an artifacts dir says what to do and exits 2
// Requirement: The run page names the suite and the flows
// Scenario: A summary with a suite
//   packages/report-web/src/views.test.ts > run view: names the suite and the flows that say what they are, as text
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** The repo root: this file runs as packages/report-web/dist/report-web-spec.test.js. */
const repo = path.resolve(here, '..', '..', '..');
/** This file, as the map names it. */
const SELF = 'packages/report-web/src/report-web-spec.test.ts';
/** The spec (the add-report-web change is archived into it). */
const SPECS = ['openspec/specs/report-web/spec.md'];

/** `s` as regular expression source that matches it literally. */
const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('every scenario of the report-web spec maps to tests that exist', async () => {
  const specPath = SPECS.find((p) => existsSync(path.join(repo, p)));
  assert.ok(specPath, `no spec at ${SPECS.join(' or ')}`);
  const spec = await readFile(path.join(repo, specPath), 'utf8');
  const scenarios: string[] = [];
  let requirement = '';
  for (const line of spec.split(/\r?\n/)) {
    const r = /^### Requirement: (.+)$/.exec(line);
    const s = /^#### Scenario: (.+)$/.exec(line);
    if (r) requirement = r[1]!.trim();
    else if (s) scenarios.push(`${requirement} / ${s[1]!.trim()}`);
  }
  assert.ok(scenarios.length >= 28, `${scenarios.length} scenarios`);

  const lines = (await readFile(path.join(repo, SELF), 'utf8')).split(/\r?\n/);
  // The header comment block: the map. Everything after it is code.
  const headerEnd = lines.findIndex((line) => !line.startsWith('//'));
  const map = new Map<string, { file: string; name: string }[]>();
  let current: { file: string; name: string }[] | undefined;
  requirement = '';
  for (const line of lines.slice(0, headerEnd)) {
    const r = /^\/\/ Requirement: (.+)$/.exec(line);
    const s = /^\/\/ Scenario: (.+)$/.exec(line);
    const ref = /^\/\/ {3}(\S+) > (.+)$/.exec(line);
    if (r) requirement = r[1]!.trim();
    else if (s) map.set(`${requirement} / ${s[1]!.trim()}`, (current = []));
    else if (ref && current) current.push({ file: ref[1]!, name: ref[2]!.replace(/\\'/g, "'") });
  }
  assert.deepEqual([...map.keys()], scenarios, 'the map lists every scenario, under its requirement, in spec order, and nothing else');

  const sources = new Map<string, string>();
  for (const [scenario, refs] of map) {
    assert.ok(refs.length > 0, `${scenario}: no test`);
    for (const { file, name } of refs) {
      if (!sources.has(file)) sources.set(file, (await readFile(path.join(repo, file), 'utf8')).replace(/\\'/g, "'"));
      // The declaration: `test(` or `it(` whose first argument is exactly this name, in any quotes.
      const declared = new RegExp(`\\b(?:test|it)\\(\\s*(['"\`])${literal(name)}\\1`);
      assert.ok(declared.test(sources.get(file)!), `${scenario}: no test(${JSON.stringify(name)}) declared in ${file}`);
    }
  }
});
