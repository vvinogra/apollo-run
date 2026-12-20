// Live progress (`/api/progress`, `/api/events`) against real temp dirs, written the way the CLI
// sink writes events.jsonl: a line at a time, while the run has no summary.json yet.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, truncate, utimes, writeFile, type FileHandle } from 'node:fs/promises';
import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runSummaryJson } from '@apollo-run/runner';
import { parseLiveEvent, parseProgress, parseRunList, type LiveEvent, type TestProgressEvent } from './app/model.js';
import { EventsTail, MAX_LIVE_LINE_BYTES, RESCAN_EVERY, RunTracker } from './live.js';
import { MAX_SCAN_ATTEMPTS, RUN_LIST_REUSE_MS, RunListCache, listRuns } from './runs.js';
import { serveReport, type ReportServer, type ServeReportOptions } from './server.js';
import { HOSTILE, LOGIN_EVENTS, PNG, RUN, SIGNUP_ATTEMPT_1_EVENTS, SIGNUP_ATTEMPT_2_EVENTS, writeRun } from './test-helpers.js';

const TOKEN = 'live-token-0123456789abcdef';
const AUTH = { authorization: `Bearer ${TOKEN}` };
let root: string;
let dir: string;
let server: ReportServer;

const line = (r: unknown): string => `${JSON.stringify(r)}\n`;
const lines = (rs: readonly unknown[]): string => rs.map(line).join('');

/** A step-end record of a step that passed. */
const stepEnd = (index: number, status = 'passed'): unknown => ({
  type: 'step-end',
  step: { index, kind: 'action', text: `step ${index}`, source: { file: 't.yaml', line: 1, flows: [] }, status, message: 'ok', usage: {}, meteredCostUsd: 0, actionsUsed: 0, durationMs: 10 },
});

/**
 * A run in progress in `dir/<name>`: `login` is in its second step (the first finished), and
 * `auth/signup[0]` failed its first attempt and has just started its retry.
 */
async function liveRun(name: string, base = dir): Promise<string> {
  const run = path.join(base, name);
  await mkdir(path.join(run, 'tests', 'login'), { recursive: true });
  await mkdir(path.join(run, 'tests', 'auth', 'signup[0]'), { recursive: true });
  await mkdir(path.join(run, 'attempts', '2', 'auth', 'signup[0]'), { recursive: true });
  await writeFile(path.join(run, 'tests', 'login', 'events.jsonl'), lines(LOGIN_EVENTS.slice(0, 7)));
  await writeFile(path.join(run, 'tests', 'login', 'screenshot-0001.png'), PNG);
  await writeFile(path.join(run, 'tests', 'auth', 'signup[0]', 'events.jsonl'), lines(SIGNUP_ATTEMPT_1_EVENTS));
  await writeFile(path.join(run, 'attempts', '2', 'auth', 'signup[0]', 'events.jsonl'), lines(SIGNUP_ATTEMPT_2_EVENTS.slice(0, 2)));
  return run;
}

interface Reply {
  status: number;
  headers: IncomingMessage['headers'];
  body: string;
}

function get(port: number, rawPath: string, headers: Record<string, string> = AUTH): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: rawPath, headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** An open text/event-stream response, parsed as it arrives. */
class Stream {
  readonly events: { event: string; data: string; at: number }[] = [];
  readonly comments: string[] = [];
  ended = false;
  endedAt = 0;
  private buf = '';
  private waiters: (() => void)[] = [];

  constructor(private readonly req: ClientRequest, readonly res: IncomingMessage) {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      this.buf += chunk;
      this.parse();
      this.wake();
    });
    res.on('close', () => {
      this.ended = true;
      this.endedAt = Date.now();
      this.wake();
    });
    // The server dropping the connection on close is expected.
    res.on('error', () => undefined);
    req.on('error', () => undefined);
  }

  private parse(): void {
    for (let i = this.buf.indexOf('\n\n'); i !== -1; i = this.buf.indexOf('\n\n')) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      let event = 'message';
      const data: string[] = [];
      for (const l of block.split('\n')) {
        if (l.startsWith(':')) this.comments.push(l);
        else if (l.startsWith('event: ')) event = l.slice('event: '.length);
        else if (l.startsWith('data: ')) data.push(l.slice('data: '.length));
      }
      if (data.length) this.events.push({ event, data: data.join('\n'), at: Date.now() });
    }
  }

  private wake(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  /** Resolve once `pred` holds; reject after `ms`. */
  async until(pred: () => boolean, what: string, ms = 3000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!pred()) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for ${what}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  /** The test-progress events so far, as the page reads them (parseLiveEvent). */
  progress(): TestProgressEvent[] {
    return this.events.flatMap((e) => {
      const ev = parseLiveEvent(e.event, e.data);
      return ev?.event === 'test-progress' ? [ev.data] : [];
    });
  }

  close(): void {
    this.req.destroy();
  }
}

/** GET an event stream: the open Stream on 200, the reply otherwise. */
function openStream(port: number, rawPath: string, headers: Record<string, string> = AUTH): Promise<Stream | Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: rawPath, headers, agent: false }, (res) => {
      if (res.statusCode === 200) {
        resolve(new Stream(req, res));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function stream(port: number, rawPath: string): Promise<Stream> {
  const s = await openStream(port, rawPath);
  assert.ok(s instanceof Stream, `stream ${rawPath}: ${(s as Reply).status}`);
  return s;
}

const serve = (live: ServeReportOptions['live']): Promise<ReportServer> => serveReport({ dir, token: TOKEN, live });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'report-web-live-'));
  dir = path.join(root, 'artifacts');
  await writeRun(dir);
  // A run in progress outside the dir, and a symlink to it inside.
  await mkdir(path.join(root, 'outside', 'tests', 'secret'), { recursive: true });
  await writeFile(path.join(root, 'outside', 'tests', 'secret', 'events.jsonl'), lines(LOGIN_EVENTS));
  await symlink(path.join(root, 'outside'), path.join(dir, 'linked'), 'dir');
  // Not runs: no tests dir, a hidden name.
  await mkdir(path.join(dir, 'empty'));
  await mkdir(path.join(dir, '.hidden', 'tests', 'x'), { recursive: true });
  server = await serve({ pollMs: 50, heartbeatMs: 100 });
});

after(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true });
});

test('/api/runs lists a run without summary.json first, as in progress, with the tests started so far', async () => {
  await liveRun('live-list');
  const r = await get(server.port, '/api/runs');
  assert.equal(r.status, 200);
  const runs = parseRunList(JSON.parse(r.body));
  assert.deepEqual(runs.map((x) => [x.id, x.inProgress ?? false]), [['live-list', true], ['.', false]]);
  assert.equal(runs[0]!.totals.tests, 2);
  assert.equal(runs[0]!.suiteName, '');
  assert.equal(runs[0]!.startedAt, null);
});

test('/api/progress: each attempt found, its finished steps and result; summary.json present means complete', async () => {
  await liveRun('live-progress');
  const r = await get(server.port, '/api/progress?run=live-progress');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
  const body: unknown = JSON.parse(r.body);
  assert.deepEqual(body, {
    complete: false,
    unfinished: false,
    tests: [
      { id: 'auth/signup[0]', attempts: [{ n: 1, steps: 1, lastStatus: 'failed', result: 'failed' }, { n: 2, steps: 0, lastStatus: null, result: null }] },
      { id: 'login', attempts: [{ n: 1, steps: 1, lastStatus: 'passed', result: null }] },
    ],
  });
  // The page accepts it as it is.
  assert.deepEqual(parseProgress(body), body);
  // No file contents: no step text, message or screen text.
  assert.doesNotMatch(r.body, /Open the login|Screen says|<img/);
  const finished = JSON.parse((await get(server.port, '/api/progress?run=.')).body) as { complete: boolean; tests: { id: string }[] };
  assert.equal(finished.complete, true);
  assert.deepEqual(finished.tests.map((t) => t.id), ['auth/signup[0]', 'login']);
});

test('the live routes need the session: no token 401, a wrong one 401, another Host 403; the cookie works', async () => {
  await liveRun('live-auth');
  for (const p of ['/api/events?run=live-auth', '/api/progress?run=live-auth']) {
    const none = await openStream(server.port, p, {});
    assert.ok(!(none instanceof Stream));
    assert.equal(none.status, 401, p);
    const wrong = await openStream(server.port, p, { authorization: 'Bearer wrong-token-0123456789' });
    assert.ok(!(wrong instanceof Stream));
    assert.equal(wrong.status, 401, p);
    const host = await openStream(server.port, p, { ...AUTH, host: 'evil.test' });
    assert.ok(!(host instanceof Stream));
    assert.equal(host.status, 403, p);
    const site = await openStream(server.port, p, { ...AUTH, 'sec-fetch-site': 'same-site' });
    assert.ok(!(site instanceof Stream));
    assert.equal(site.status, 403, p);
  }
  // What a browser does: the token once for a session cookie, then EventSource with the cookie only.
  const login = await get(server.port, `/?token=${TOKEN}`, {});
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const s = await openStream(server.port, '/api/events?run=live-auth', { cookie, 'sec-fetch-site': 'same-origin', origin: `http://127.0.0.1:${server.port}` });
  assert.ok(s instanceof Stream);
  assert.equal(s.res.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(s.res.headers['cache-control'], 'no-store');
  assert.ok(s.res.headers['content-security-policy']);
  s.close();
  // The cookie alone is not enough: a request another page makes (another Origin, another local
  // port, or fetch metadata saying so) is refused, stream and snapshot alike.
  for (const p of ['/api/events?run=live-auth', '/api/progress?run=live-auth']) {
    const foreign: Record<string, string>[] = [
      { cookie, origin: 'http://evil.test' },
      { cookie, origin: `http://127.0.0.1:${server.port + 1}` },
      { cookie, origin: `https://127.0.0.1:${server.port}` },
      { cookie, origin: 'null' },
      { cookie, 'sec-fetch-site': 'cross-site' },
      { cookie, 'sec-fetch-site': 'same-site', origin: `http://localhost:${server.port + 1}` },
    ];
    for (const headers of foreign) {
      const r = await openStream(server.port, p, headers);
      assert.ok(!(r instanceof Stream), `${p} ${JSON.stringify(headers)} streams`);
      assert.equal(r.status, 403, `${p} ${JSON.stringify(headers)}`);
    }
  }
});

test('the live routes refuse run ids that are not runs of the dir: 404, nothing leaked', async () => {
  const bad = [
    '', 'run=', 'run=..', 'run=..%2Foutside', 'run=%2e%2e', 'run=%2E%2E%2Foutside', 'run=../outside', 'run=a%2Fb', 'run=a/b',
    'run=linked', 'run=missing', 'run=empty%00', 'run=tests', 'run=attempts', 'run=.hidden', `run=${encodeURIComponent(path.join(root, 'outside'))}`,
    'run=CON', 'run=%5C..%5Coutside', 'run=summary.json',
  ];
  for (const q of bad) {
    for (const route of ['/api/events', '/api/progress']) {
      const p = `${route}?${q}`;
      const r = await openStream(server.port, p);
      assert.ok(!(r instanceof Stream), `${p} streams`);
      assert.equal(r.status, 404, p);
      assert.doesNotMatch(r.body, /secret|outside|\//, `${p} leaks nothing`);
    }
  }
  // A plain dir with no tests dir is not refused, just empty.
  assert.deepEqual(JSON.parse((await get(server.port, '/api/progress?run=empty')).body), { complete: false, unfinished: false, tests: [] });
});

test('a step that finishes reaches the stream within 2 seconds; the stream starts with the whole state', async () => {
  const run = await liveRun('live-step');
  const s = await stream(server.port, '/api/events?run=live-step');
  try {
    await s.until(() => s.progress().length >= 3, 'the first events');
    assert.deepEqual(s.events[0], { event: 'run-updated', data: '{"complete":false,"unfinished":false}', at: s.events[0]!.at });
    assert.deepEqual(s.progress().map((p) => [p.testId, p.attempt, p.steps, p.lastStatus, p.result]), [
      ['auth/signup[0]', 1, 1, 'failed', 'failed'],
      ['login', 1, 1, 'passed', null],
      ['auth/signup[0]', 2, 0, null, null],
    ]);
    // The rest of step 1 of login, as the sink appends it: its last line is its step-end.
    const appended = Date.now();
    await appendFile(path.join(run, 'tests', 'login', 'events.jsonl'), lines(LOGIN_EVENTS.slice(7, 12)));
    await s.until(() => s.progress().some((p) => p.testId === 'login' && p.steps === 2), 'the finished step');
    const ev = s.progress().find((p) => p.testId === 'login' && p.steps === 2)!;
    assert.deepEqual(ev, { testId: 'login', attempt: 1, steps: 2, lastStatus: 'failed', result: null });
    const took = s.events.find((e) => e.data.includes('"steps":2'))!.at - appended;
    assert.ok(took < 2000, `took ${took} ms`);
    // Small events only: never the step's text, message or the hostile screen text.
    assert.ok(s.events.every((e) => !e.data.includes(HOSTILE) && !e.data.includes('Type ') && e.data.length < 300));
    // The snapshot agrees.
    const progress = parseProgress(JSON.parse((await get(server.port, '/api/progress?run=live-step')).body))!;
    assert.deepEqual(progress.tests.find((t) => t.id === 'login')!.attempts, [{ n: 1, steps: 2, lastStatus: 'failed', result: null }]);
  } finally {
    s.close();
  }
});

test('a line without its newline yet is not counted; a new test, a retry and a truncated file are', async () => {
  const run = await liveRun('live-partial');
  const login = path.join(run, 'tests', 'login', 'events.jsonl');
  const s = await stream(server.port, '/api/events?run=live-partial');
  try {
    await s.until(() => s.progress().length >= 3, 'the first events');
    const text = JSON.stringify(stepEnd(2));
    await appendFile(login, text.slice(0, 40));
    await sleep(300);
    assert.equal(s.progress().filter((p) => p.testId === 'login').length, 1, 'half a line is no event');
    await appendFile(login, `${text.slice(40)}\n`);
    await s.until(() => s.progress().some((p) => p.testId === 'login' && p.steps === 2), 'the completed line');
    // A broken line counts as nothing but still is a change.
    await appendFile(login, '{broken\n');
    await s.until(() => s.progress().filter((p) => p.testId === 'login').length === 3, 'the broken line');
    assert.equal(s.progress().at(-1)!.steps, 2);
    // A test that starts, and a retry.
    await mkdir(path.join(run, 'tests', 'logout'), { recursive: true });
    await writeFile(path.join(run, 'tests', 'logout', 'events.jsonl'), '');
    await s.until(() => s.progress().some((p) => p.testId === 'logout'), 'the new test');
    await mkdir(path.join(run, 'attempts', '3', 'auth', 'signup[0]'), { recursive: true });
    await writeFile(path.join(run, 'attempts', '3', 'auth', 'signup[0]', 'events.jsonl'), lines([stepEnd(0)]));
    await s.until(() => s.progress().some((p) => p.testId === 'auth/signup[0]' && p.attempt === 3 && p.steps === 1), 'the retry');
    // The sink starts a file again (same name, emptied): counted again from the start.
    await truncate(login, 0);
    await s.until(() => s.progress().at(-1)?.testId === 'login' && s.progress().at(-1)?.steps === 0, 'the truncated file');
  } finally {
    s.close();
  }
});

test('summary.json written: run-updated says complete, and the run is no longer listed as in progress', async () => {
  const run = await liveRun('live-done');
  const s = await stream(server.port, '/api/events?run=live-done');
  try {
    await s.until(() => s.progress().length >= 3, 'the first events');
    await writeFile(path.join(run, 'summary.json'), JSON.stringify(runSummaryJson({ ...RUN, suiteName: 'done' })));
    await s.until(() => s.events.some((e) => e.event === 'run-updated' && e.data === '{"complete":true,"unfinished":false}'), 'run-updated');
    const runs = parseRunList(JSON.parse((await get(server.port, '/api/runs')).body));
    const done = runs.find((r) => r.id === 'live-done')!;
    assert.equal(done.inProgress, undefined);
    assert.equal(done.suiteName, 'done');
  } finally {
    s.close();
  }
});

test('a summary.json written while the run goes (state: running) is not its result: the run stays in progress until the final one', async () => {
  const run = await liveRun('live-summary');
  // What `apollo-run run` writes when its tests start and after each one: this run's summary so far.
  const sofar = { ...runSummaryJson({ ...RUN, suiteName: 'so far' }), state: 'running', outcome: null, exitCode: null };
  await writeFile(path.join(run, 'summary.json'), JSON.stringify(sofar));

  const listed = async (): Promise<[boolean, string] | undefined> => {
    const r = parseRunList(JSON.parse((await get(server.port, '/api/runs')).body)).find((x) => x.id === 'live-summary');
    return r && [r.inProgress ?? false, r.suiteName];
  };
  // Listed as a run with no summary.json: in progress, with the tests started so far, not as a finished run.
  assert.deepEqual(await listed(), [true, '']);
  const progress = JSON.parse((await get(server.port, '/api/progress?run=live-summary')).body) as { complete: boolean; unfinished: boolean; tests: { id: string }[] };
  assert.deepEqual([progress.complete, progress.unfinished, progress.tests.map((t) => t.id)], [false, false, ['auth/signup[0]', 'login']]);

  const s = await stream(server.port, '/api/events?run=live-summary');
  try {
    await s.until(() => s.events.some((e) => e.event === 'run-updated'), 'the first run-updated');
    assert.equal(s.events.find((e) => e.event === 'run-updated')!.data, '{"complete":false,"unfinished":false}');
    // Rewritten after a test finished: still going, so nothing says the run is complete.
    await writeFile(path.join(run, 'summary.tmp'), JSON.stringify({ ...sofar, durationMs: 123_456 }));
    await rename(path.join(run, 'summary.tmp'), path.join(run, 'summary.json'));
    await appendFile(path.join(run, 'tests', 'login', 'events.jsonl'), line(stepEnd(1)));
    await s.until(() => s.progress().some((e) => e.testId === 'login' && e.steps === 2), 'the step that finished');
    assert.ok(!s.events.some((e) => e.event === 'run-updated' && e.data.includes('"complete":true')));
    assert.deepEqual(await listed(), [true, '']);
    // The final summary (state: done) replaces it: now the run is complete, and listed as finished.
    await writeFile(path.join(run, 'summary.tmp'), JSON.stringify(runSummaryJson({ ...RUN, suiteName: 'the end' })));
    await rename(path.join(run, 'summary.tmp'), path.join(run, 'summary.json'));
    await s.until(() => s.events.some((e) => e.event === 'run-updated' && e.data === '{"complete":true,"unfinished":false}'), 'run-updated: complete');
    assert.deepEqual(await listed(), [false, 'the end']);
  } finally {
    s.close();
  }

  // A run that was killed leaves its last summary (state: running): unfinished once nothing changes, like one that left none.
  const killed = await liveRun('live-killed');
  await writeFile(path.join(killed, 'summary.json'), JSON.stringify(sofar));
  const muchLater = Date.now() + 11 * 60_000;
  assert.equal((await listRuns(dir, { now: muchLater })).find((r) => r.id === 'live-killed')!.unfinished, true);
  const later = new RunTracker(dir, ['live-killed'], { now: () => muchLater });
  assert.deepEqual((await later.poll())[0], { event: 'run-updated', data: { complete: false, unfinished: true } });
  // The summary's text is read once per change, not on every look.
  const tracker = new RunTracker(dir, ['live-killed']);
  await tracker.poll();
  assert.deepEqual([tracker.snapshot().complete, tracker.snapshot().unfinished], [false, false]);
  await writeFile(path.join(killed, 'summary.json'), JSON.stringify(runSummaryJson({ ...RUN, suiteName: 'done after all' })));
  await tracker.poll();
  assert.equal(tracker.snapshot().complete, true);
  // One that is not JSON is taken as before: a summary.json that is there.
  await writeFile(path.join(killed, 'summary.json'), '{"state":"running"');
  const broken = new RunTracker(dir, ['live-killed']);
  await broken.poll();
  assert.equal(broken.snapshot().complete, true);
});

test('idle streams get a heartbeat comment', async () => {
  await liveRun('live-heartbeat');
  const s = await stream(server.port, '/api/events?run=live-heartbeat');
  try {
    await s.until(() => s.comments.includes(': heartbeat'), 'a heartbeat', 2000);
  } finally {
    s.close();
  }
});

test('HEAD on the stream: its type, no body, no stream kept open', async () => {
  await liveRun('live-head');
  const r = await new Promise<{ status: number; type: string | undefined }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path: '/api/events?run=live-head', method: 'HEAD', headers: AUTH, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode!, type: res.headers['content-type'] }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.deepEqual(r, { status: 200, type: 'text/event-stream; charset=utf-8' });
});

test('at most maxClients streams: one more gets 503 until one closes', async () => {
  await liveRun('live-limit');
  const small = await serve({ pollMs: 50, maxClients: 2 });
  const open: Stream[] = [];
  try {
    open.push(await stream(small.port, '/api/events?run=live-limit'), await stream(small.port, '/api/events?run=.'));
    const third = await openStream(small.port, '/api/events?run=live-limit');
    assert.ok(!(third instanceof Stream));
    assert.equal(third.status, 503);
    assert.equal(third.headers['retry-after'], '5');
    // The snapshot is not a stream: still answered.
    assert.equal((await get(small.port, '/api/progress?run=live-limit')).status, 200);
    open.shift()!.close();
    let again: Stream | Reply | undefined;
    for (let i = 0; i < 40 && !(again instanceof Stream); i++) {
      await sleep(25);
      again = await openStream(small.port, '/api/events?run=live-limit');
    }
    assert.ok(again instanceof Stream, 'a stream opens once one closed');
    open.push(again);
  } finally {
    for (const s of open) s.close();
    await small.close();
  }
});

test('close() ends every open stream at once', async () => {
  await liveRun('live-close');
  const s2 = await serve({ pollMs: 50, heartbeatMs: 60_000 });
  const a = await stream(s2.port, '/api/events?run=live-close');
  const b = await stream(s2.port, '/api/events?run=live-close');
  await a.until(() => a.progress().length >= 3, 'the first events');
  const started = Date.now();
  await s2.close();
  await a.until(() => a.ended, 'stream a to end', 1000);
  await b.until(() => b.ended, 'stream b to end', 1000);
  assert.ok(Date.now() - started < 1000, `closed after ${Date.now() - started} ms`);
  // The port no longer answers.
  await assert.rejects(get(s2.port, '/api/runs'));
});

test('no handle is left behind: a process that serves, streams and closes exits by itself', { timeout: 20_000 }, async () => {
  await liveRun('live-child');
  const script = `
    import { request } from 'node:http';
    const { serveReport } = await import(process.argv[1]);
    const token = 'child-token-0123456789abcdef';
    const s = await serveReport({ dir: process.argv[2], token, live: { pollMs: 20, heartbeatMs: 30 } });
    await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: s.port, path: '/api/events?run=live-child', agent: false, headers: { authorization: 'Bearer ' + token } }, (res) => {
        if (res.statusCode !== 200) reject(new Error('status ' + res.statusCode));
        let seen = '';
        res.setEncoding('utf8');
        res.on('error', () => {});
        res.on('data', (c) => { seen += c; if (seen.includes('heartbeat') && seen.includes('test-progress')) resolve(); });
      });
      req.on('error', () => {});
      req.end();
    });
    await s.close();
    console.log('closed');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, new URL('./server.js', import.meta.url).href, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c: Buffer) => (out += c.toString()));
  child.stderr.on('data', (c: Buffer) => (out += c.toString()));
  const code = await new Promise<number | string>((resolve) => {
    const t = setTimeout(() => {
      child.kill('SIGKILL');
      resolve('still running 10 s after close');
    }, 10_000);
    child.on('exit', (c) => {
      clearTimeout(t);
      resolve(c ?? 'killed');
    });
  });
  assert.equal(code, 0, out);
  assert.match(out, /closed/);
});

test('live options are checked', async () => {
  await assert.rejects(serveReport({ dir, live: { pollMs: 0 } }), /live\.pollMs/);
  await assert.rejects(serveReport({ dir, live: { maxClients: 1.5 } }), /live\.maxClients/);
  await assert.rejects(serveReport({ dir, live: { heartbeatMs: Number.NaN } }), /live\.heartbeatMs/);
});

/** Set the mtime of `p` and of everything below it to `ms`. */
async function age(p: string, ms: number): Promise<void> {
  const when = new Date(ms);
  for (const e of await readdir(p, { withFileTypes: true, recursive: true })) await utimes(path.join(e.parentPath, e.name), when, when);
  await utimes(p, when, when);
}

const ELEVEN_MINUTES = 11 * 60_000;

test('a run whose events stopped changing 10 minutes ago is unfinished, not in progress; written to again, it is live again', async () => {
  const run = await liveRun('live-stale');
  await age(run, Date.now() - ELEVEN_MINUTES);
  const entry = parseRunList(JSON.parse((await get(server.port, '/api/runs')).body)).find((r) => r.id === 'live-stale')!;
  assert.equal(entry.unfinished, true);
  assert.equal(entry.inProgress, undefined);
  assert.equal(entry.totals.tests, 2);
  const p = parseProgress(JSON.parse((await get(server.port, '/api/progress?run=live-stale')).body))!;
  assert.deepEqual([p.complete, p.unfinished, p.tests.length], [false, true, 2]);
  const s = await stream(server.port, '/api/events?run=live-stale');
  try {
    await s.until(() => s.progress().length >= 3, 'the first events');
    // What the page reads to stop following.
    assert.equal(s.events[0]!.data, '{"complete":false,"unfinished":true}');
    await appendFile(path.join(run, 'tests', 'login', 'events.jsonl'), line(stepEnd(1)));
    await s.until(() => s.events.some((e) => e.data === '{"complete":false,"unfinished":false}'), 'live again');
  } finally {
    s.close();
  }
  assert.equal((await listRuns(dir)).find((r) => r.id === 'live-stale')!.inProgress, true);
  // The limit and the clock: a fake clock 11 minutes on, or a limit shorter than the run's silence.
  assert.equal((await listRuns(dir, { now: Date.now() + ELEVEN_MINUTES })).find((r) => r.id === 'live-stale')!.unfinished, true);
  assert.equal((await listRuns(dir, { now: Date.now() + 5000, unfinishedAfterMs: 1000 })).find((r) => r.id === 'live-stale')!.unfinished, true);
  const later = new RunTracker(dir, ['live-stale'], { now: () => Date.now() + ELEVEN_MINUTES });
  assert.deepEqual((await later.poll())[0], { event: 'run-updated', data: { complete: false, unfinished: true } });
  assert.equal(later.snapshot().unfinished, true);
  const now = new RunTracker(dir, ['live-stale']);
  await now.poll();
  assert.equal(now.snapshot().unfinished, false);
  // A run with summary.json is complete, never unfinished, however old.
  const done = new RunTracker(dir, [], { now: () => Date.now() + 365 * 24 * 3_600_000 });
  await done.poll();
  assert.deepEqual([done.snapshot().complete, done.snapshot().unfinished], [true, false]);
});

test('inside a live run, a symlinked or FIFO events.jsonl and a symlinked test dir are never listed or read', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  const run = await liveRun('live-links');
  const outside = path.join(root, 'outside', 'tests', 'secret', 'events.jsonl');
  await mkdir(path.join(run, 'tests', 'linked-file'));
  await symlink(outside, path.join(run, 'tests', 'linked-file', 'events.jsonl'));
  await symlink(path.join(root, 'outside', 'tests', 'secret'), path.join(run, 'tests', 'linked-dir'), 'dir');
  // A symlink that stays inside the run is still a symlink.
  await symlink(path.join(run, 'tests', 'login'), path.join(run, 'tests', 'login-again'), 'dir');
  await mkdir(path.join(run, 'tests', 'pipe'));
  execFileSync('mkfifo', [path.join(run, 'tests', 'pipe', 'events.jsonl')]);
  const started = Date.now();
  const p = parseProgress(JSON.parse((await get(server.port, '/api/progress?run=live-links')).body))!;
  assert.deepEqual(p.tests.map((t) => t.id), ['auth/signup[0]', 'login']);
  assert.ok(Date.now() - started < 2000, 'no FIFO waited on');
  assert.equal(parseRunList(JSON.parse((await get(server.port, '/api/runs')).body)).find((r) => r.id === 'live-links')!.totals.tests, 2);
  const s = await stream(server.port, '/api/events?run=live-links');
  try {
    await s.until(() => s.progress().length >= 3, 'the first events');
    assert.deepEqual([...new Set(s.progress().map((e) => e.testId))].sort(), ['auth/signup[0]', 'login']);
    // Swapped in after the first look: a FIFO, then a symlink out of the dir. Neither is read and the
    // stream goes on with the other tests' changes.
    const login = path.join(run, 'tests', 'login', 'events.jsonl');
    const retry = path.join(run, 'attempts', '2', 'auth', 'signup[0]', 'events.jsonl');
    await rm(login);
    execFileSync('mkfifo', [login]);
    await appendFile(retry, line(stepEnd(0)));
    await s.until(() => s.progress().some((e) => e.attempt === 2 && e.steps === 1), 'a change past the FIFO');
    await rm(login);
    await symlink(outside, login);
    await appendFile(retry, line(stepEnd(1)));
    await s.until(() => s.progress().some((e) => e.attempt === 2 && e.steps === 2), 'a change past the symlink');
    // The outside file has two step-end lines: never counted for login.
    assert.ok(s.progress().filter((e) => e.testId === 'login').every((e) => e.steps === 1));
  } finally {
    s.close();
  }
  // login has no regular events.jsonl any more: dropped from the snapshot.
  const after = parseProgress(JSON.parse((await get(server.port, '/api/progress?run=live-links')).body))!;
  assert.deepEqual(after.tests.map((t) => t.id), ['auth/signup[0]']);
});

/** An EventsTail that keeps each complete line it counts, as text. */
class Lines extends EventsTail {
  readonly lines: string[] = [];
  protected override count(line: Buffer): void {
    this.lines.push(line.toString('utf8'));
    super.count(line);
  }
}

async function tailDir(): Promise<{ d: string; f: string; parts: string[] }> {
  const d = await mkdtemp(path.join(root, 'tail-'));
  return { d, f: path.join(d, 'events.jsonl'), parts: ['events.jsonl'] };
}

test('EventsTail: a file emptied and written again in place is counted from the start, even when it grew past the old size', async () => {
  const { d, f, parts } = await tailDir();
  await writeFile(f, lines([stepEnd(0), stepEnd(1), stepEnd(2)]));
  const tail = new EventsTail();
  assert.equal(await tail.update(d, parts), true);
  assert.equal(tail.counts.steps, 3);
  const ino = (await stat(f)).ino;
  const before = (await stat(f)).size;
  // Same inode, emptied, then longer than before: the size alone does not show it.
  await truncate(f, 0);
  await appendFile(f, lines([stepEnd(0, 'failed'), { type: 'agent', pad: 'x'.repeat(before) }]));
  assert.equal((await stat(f)).ino, ino);
  assert.ok((await stat(f)).size > before);
  assert.equal(await tail.update(d, parts), true);
  assert.deepEqual(tail.counts, { steps: 1, lastStatus: 'failed', result: null });
  // Rewritten to the very same size. (Its mtime is set apart: the kernel's clock is coarser than a test.)
  await writeFile(f, (await readFile(f, 'utf8')).replace('"failed"', '"passed"'));
  await utimes(f, new Date(), new Date(Date.now() + 1000));
  assert.equal(await tail.update(d, parts), true);
  assert.deepEqual(tail.counts, { steps: 1, lastStatus: 'passed', result: null });
  // Appended to: only the new line is read.
  await appendFile(f, line(stepEnd(1, 'failed')));
  assert.equal(await tail.update(d, parts), true);
  assert.deepEqual(tail.counts, { steps: 2, lastStatus: 'failed', result: null });
  assert.equal(await tail.update(d, parts), false, 'nothing new');
});

test('EventsTail: a line over 4 MiB is skipped, written at once or over several looks; an unfinished line is read again, whole', async () => {
  const { d, f, parts } = await tailDir();
  const big = JSON.stringify({ type: 'step-end', step: { status: 'passed', pad: 'x'.repeat(MAX_LIVE_LINE_BYTES) } });
  const tail = new Lines();
  await writeFile(f, `${big}\n${line(stepEnd(0))}`);
  assert.equal(await tail.update(d, parts), true);
  assert.equal(tail.counts.steps, 1);
  assert.equal(tail.lines.length, 1, 'the long line is not counted');
  // Over several looks: under the limit at first (kept on disk, not in memory), then past it.
  const third = 3 * 1024 * 1024;
  await appendFile(f, big.slice(0, third));
  assert.equal(await tail.update(d, parts), false);
  await appendFile(f, big.slice(third));
  assert.equal(await tail.update(d, parts), false);
  await appendFile(f, `\n${line(stepEnd(1, 'failed'))}`);
  assert.equal(await tail.update(d, parts), true);
  assert.deepEqual(tail.counts, { steps: 2, lastStatus: 'failed', result: null });
  assert.equal(tail.lines.length, 2);
  // A long line under the limit, finished at a later look, is counted once and whole.
  const long = JSON.stringify({ type: 'step-end', step: { status: 'passed', pad: 'y'.repeat(third) } });
  await appendFile(f, long.slice(0, 1000));
  assert.equal(await tail.update(d, parts), false);
  await appendFile(f, long.slice(1000, 2 * 1024 * 1024));
  assert.equal(await tail.update(d, parts), false);
  await appendFile(f, `${long.slice(2 * 1024 * 1024)}\n`);
  assert.equal(await tail.update(d, parts), true);
  assert.equal(tail.lines.at(-1), long);
  assert.equal(tail.counts.steps, 3);
});

test('EventsTail: a multi-byte character split between two writes, or between two reads of one look, is decoded whole', async () => {
  const { d, f, parts } = await tailDir();
  const tail = new Lines();
  const first = JSON.stringify({ type: 'step-end', step: { status: 'passed', text: 'Tippe „Grüße“ ✓ 日本語 🚀 ok' } });
  const bytes = Buffer.from(`${first}\n`);
  const cut = bytes.indexOf(Buffer.from('🚀')) + 2;
  await writeFile(f, bytes.subarray(0, cut));
  // Seen for the first time (a change), with no complete line yet.
  assert.equal(await tail.update(d, parts), true);
  assert.deepEqual(tail.lines, []);
  assert.equal(await tail.update(d, parts), false);
  await appendFile(f, bytes.subarray(cut));
  assert.equal(await tail.update(d, parts), true);
  assert.deepEqual(tail.lines, [first]);
  // One look reads 1 MiB at a time: put a 4-byte character across that boundary.
  const prefix = '{"type":"step-end","step":{"status":"failed","text":"';
  const fill = 1024 * 1024 - Buffer.byteLength(prefix) - 2;
  const pad = 'a'.repeat(fill % 2) + 'é'.repeat(Math.floor(fill / 2));
  const second = `${prefix}${pad}🚀"}}`;
  assert.equal(Buffer.from(second).indexOf(Buffer.from('🚀')), 1024 * 1024 - 2);
  await appendFile(f, `${second}\n`);
  assert.equal(await tail.update(d, parts), true);
  assert.equal(tail.lines.length, 2);
  assert.equal(tail.lines[1], second);
  assert.deepEqual(tail.counts, { steps: 2, lastStatus: 'failed', result: null });
});

test('EventsTail never reads a FIFO or follows a symlink, also when one is swapped in after a look', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
  const { d, f, parts } = await tailDir();
  await writeFile(f, line(stepEnd(0)));
  const tail = new EventsTail();
  assert.equal(await tail.update(d, parts), true);
  await rm(f);
  execFileSync('mkfifo', [f]);
  const started = Date.now();
  assert.equal(await tail.update(d, parts), false);
  assert.ok(Date.now() - started < 2000);
  await rm(f);
  await symlink(path.join(root, 'outside', 'tests', 'secret', 'events.jsonl'), f);
  assert.equal(await tail.update(d, parts), false);
  assert.deepEqual(tail.counts, { steps: 1, lastStatus: 'passed', result: null });
});

const ids = (events: LiveEvent[]): string[] => events.map((e) => (e.event === 'test-progress' ? `${e.data.testId}#${e.data.attempt}` : e.event));

test('RunTracker: one file that cannot be read does not hold back the others\' changes, and is read again next look', async () => {
  await liveRun('tracker-error');
  let failing = true;
  class Flaky extends EventsTail {
    override async update(d: string, p: readonly string[]): Promise<boolean> {
      if (failing && p.includes('login')) throw new Error('EIO');
      return super.update(d, p);
    }
  }
  const t = new RunTracker(dir, ['tracker-error'], { newTail: () => new Flaky() });
  assert.deepEqual(ids(await t.poll()), ['run-updated', 'auth/signup[0]#1', 'auth/signup[0]#2']);
  failing = false;
  assert.deepEqual(ids(await t.poll()), ['login#1']);
  assert.deepEqual(t.snapshot().tests.map((x) => [x.id, x.attempts.map((a) => a.steps)]), [['auth/signup[0]', [1, 0]], ['login', [1]]]);
});

test('RunTracker drops attempts that are gone after a complete scan, and never holds more than a scan finds', { timeout: 60_000 }, async () => {
  const run = await liveRun('tracker-prune');
  const t = new RunTracker(dir, ['tracker-prune']);
  await t.poll();
  assert.equal(t.size, 3);
  await rm(path.join(run, 'tests', 'login'), { recursive: true });
  await rm(path.join(run, 'attempts'), { recursive: true });
  await t.poll();
  assert.equal(t.size, 1);
  assert.deepEqual(t.snapshot().tests.map((x) => [x.id, x.attempts.map((a) => a.n)]), [['auth/signup[0]', [1]]]);
  // More attempts than one scan reports: the scan is cut short, and what it no longer reaches is
  // dropped once the tracker would hold more than MAX_SCAN_ATTEMPTS.
  const many = path.join(root, 'many');
  const name = (i: number): string => `t${String(i).padStart(4, '0')}`;
  for (let i = 0; i < MAX_SCAN_ATTEMPTS + 2; i++) {
    await mkdir(path.join(many, 'tests', name(i)), { recursive: true });
    await writeFile(path.join(many, 'tests', name(i), 'events.jsonl'), '');
  }
  const big = new RunTracker(root, ['many']);
  await big.poll();
  assert.equal(big.size, MAX_SCAN_ATTEMPTS);
  await rm(path.join(many, 'tests', name(0)), { recursive: true });
  await big.poll();
  assert.equal(big.size, MAX_SCAN_ATTEMPTS);
  const found = big.snapshot().tests.map((x) => x.id);
  assert.ok(!found.includes(name(0)) && found.includes(name(MAX_SCAN_ATTEMPTS)));
});

/** An EventsTail that counts the times it opens its file. */
class Counting extends EventsTail {
  opens = 0;
  protected override open(d: string, p: readonly string[]): Promise<FileHandle> {
    this.opens++;
    return super.open(d, p);
  }
}

test('EventsTail opens its file only when its lstat changed: looks at an unchanged file open nothing, and a symlink or FIFO is never opened', async () => {
  const { d, f, parts } = await tailDir();
  await writeFile(f, lines([stepEnd(0)]));
  const tail = new Counting();
  assert.equal(await tail.update(d, parts), true);
  assert.equal(tail.opens, 1);
  for (let i = 0; i < 5; i++) assert.equal(await tail.update(d, parts), false);
  assert.equal(tail.opens, 1, 'not opened again while unchanged');
  assert.equal(tail.mtimeMs, (await stat(f)).mtimeMs);
  await appendFile(f, line(stepEnd(1)));
  assert.equal(await tail.update(d, parts), true);
  assert.equal(tail.opens, 2);
  // Touched only: opened, nothing new.
  await utimes(f, new Date(), new Date(Date.now() + 2000));
  assert.equal(await tail.update(d, parts), false);
  assert.equal(tail.opens, 3);
  assert.equal(await tail.update(d, parts), false);
  assert.equal(tail.opens, 3);
  // Replaced by another file: opened, counted from the start.
  await writeFile(`${f}.new`, line(stepEnd(0, 'failed')));
  await rm(f);
  await writeFile(f, await readFile(`${f}.new`));
  assert.equal(await tail.update(d, parts), true);
  assert.equal(tail.opens, 4);
  assert.deepEqual(tail.counts, { steps: 1, lastStatus: 'failed', result: null });
  assert.equal(tail.present, true);
  // Gone: nothing opened, and the tail says so.
  await rm(f);
  assert.equal(await tail.update(d, parts), false);
  assert.equal(tail.present, false);
  assert.equal(tail.opens, 4);
  if (process.platform !== 'win32') {
    await symlink(`${f}.new`, f);
    assert.equal(await tail.update(d, parts), false);
    await rm(f);
    execFileSync('mkfifo', [f]);
    assert.equal(await tail.update(d, parts), false);
    assert.equal(tail.opens, 4, 'neither is opened');
    assert.equal(tail.present, false);
  }
});

test('RunTracker: looks at an unchanged run open no events.jsonl; an appended one is opened alone', async () => {
  const run = await liveRun('tracker-opens');
  const tails: Counting[] = [];
  const t = new RunTracker(dir, ['tracker-opens'], {
    newTail: () => {
      const c = new Counting();
      tails.push(c);
      return c;
    },
  });
  await t.poll();
  const opens = (): number => tails.reduce((n, c) => n + c.opens, 0);
  assert.equal(tails.length, 3);
  assert.equal(opens(), 3);
  // A walk of the dirs comes in between too: still nothing opened.
  for (let i = 0; i < 2 * RESCAN_EVERY; i++) assert.deepEqual(await t.poll(), []);
  assert.equal(opens(), 3);
  await appendFile(path.join(run, 'tests', 'login', 'events.jsonl'), line(stepEnd(1)));
  assert.deepEqual(ids(await t.poll()), ['login#1']);
  assert.equal(opens(), 4);
});

test('EventsTail: past maxBytes the counts stop changing, and a line the cap cuts is never counted', async () => {
  const { d, f, parts } = await tailDir();
  const one = line(stepEnd(0));
  const len = Buffer.byteLength(one);
  const tail = new Lines({ maxBytes: 2 * len + 10 });
  await writeFile(f, one + one);
  assert.equal(await tail.update(d, parts), true);
  assert.equal(tail.counts.steps, 2);
  // The third line ends past the cap: not counted, now or later.
  await appendFile(f, line(stepEnd(1, 'failed')));
  assert.equal(await tail.update(d, parts), false);
  await appendFile(f, line(stepEnd(2)));
  assert.equal(await tail.update(d, parts), false);
  assert.deepEqual(tail.counts, { steps: 2, lastStatus: 'passed', result: null });
  assert.equal(tail.lines.length, 2);
  // Written again from the start (shorter): counted again, up to the cap.
  await writeFile(f, line(stepEnd(0, 'failed')));
  assert.equal(await tail.update(d, parts), true);
  assert.deepEqual(tail.counts, { steps: 1, lastStatus: 'failed', result: null });
});

test('RunTracker walks the run\'s dirs every RESCAN_EVERY looks, and at once when its dir, tests/ or attempts/ changed or a known file went', async () => {
  const run = await liveRun('tracker-rescan');
  const t = new RunTracker(dir, ['tracker-rescan']);
  await t.poll();
  assert.equal(t.scans, 1);
  for (let i = 1; i < RESCAN_EVERY; i++) await t.poll();
  assert.equal(t.scans, 1);
  await t.poll();
  assert.equal(t.scans, 2);
  const has = (id: string, n = 1): boolean => t.snapshot().tests.some((x) => x.id === id && x.attempts.some((a) => a.n === n));
  // A test deeper down (tests/auth/ is there already) changes none of the three: found at the next walk.
  await sleep(20);
  await mkdir(path.join(run, 'tests', 'auth', 'login[1]'));
  await writeFile(path.join(run, 'tests', 'auth', 'login[1]', 'events.jsonl'), line(stepEnd(0)));
  for (let i = 1; i < RESCAN_EVERY; i++) {
    await t.poll();
    assert.ok(!has('auth/login[1]'), `look ${i}`);
  }
  await t.poll();
  assert.ok(has('auth/login[1]'));
  // A new test: tests/ changed, found at the next look.
  await sleep(20);
  await mkdir(path.join(run, 'tests', 'logout'));
  await writeFile(path.join(run, 'tests', 'logout', 'events.jsonl'), '');
  await t.poll();
  assert.ok(has('logout'));
  // A new retry round: attempts/ changed.
  await sleep(20);
  await mkdir(path.join(run, 'attempts', '3', 'login'), { recursive: true });
  await writeFile(path.join(run, 'attempts', '3', 'login', 'events.jsonl'), '');
  await t.poll();
  assert.ok(has('login', 3));
  // A known attempt's file removed: dropped at the next look.
  const scans = t.scans;
  await rm(path.join(run, 'tests', 'logout', 'events.jsonl'));
  await t.poll();
  assert.ok(!has('logout'));
  assert.equal(t.scans, scans + 1);
});

test('listRuns with a RunListCache: a run is walked again only when its dirs changed or RUN_LIST_REUSE_MS later; a summary.json is read again only when it changed', async () => {
  const base = path.join(root, 'cached-runs');
  await writeRun(base);
  const run = await liveRun('killed', base);
  await age(run, Date.now() - ELEVEN_MINUTES);
  const cache = new RunListCache();
  const t0 = Date.now();
  const entry = async (now: number): Promise<{ unfinished?: true; inProgress?: true; tests: number }> => {
    const e = (await listRuns(base, { cache, now })).find((r) => r.id === 'killed')!;
    return { ...(e.unfinished ? { unfinished: true as const } : {}), ...(e.inProgress ? { inProgress: true as const } : {}), tests: e.totals.tests };
  };
  assert.deepEqual(await entry(t0), { unfinished: true, tests: 2 });
  assert.equal(cache.computed, 2, 'the root run and the killed run');
  // Nothing changed: nothing read or walked again.
  assert.deepEqual(await entry(t0 + 1000), { unfinished: true, tests: 2 });
  assert.equal(cache.computed, 2);
  // A line appended changes no dir: what was found stays until RUN_LIST_REUSE_MS have passed.
  await appendFile(path.join(run, 'tests', 'login', 'events.jsonl'), line(stepEnd(1)));
  assert.deepEqual(await entry(t0 + 2000), { unfinished: true, tests: 2 });
  assert.equal(cache.computed, 2);
  assert.deepEqual(await entry(t0 + RUN_LIST_REUSE_MS), { inProgress: true, tests: 2 });
  assert.equal(cache.computed, 3);
  // A test that starts changes tests/: walked again at once.
  await sleep(20);
  await mkdir(path.join(run, 'tests', 'logout'));
  await writeFile(path.join(run, 'tests', 'logout', 'events.jsonl'), '');
  assert.deepEqual(await entry(t0 + RUN_LIST_REUSE_MS + 1), { inProgress: true, tests: 3 });
  assert.equal(cache.computed, 4);
  // summary.json written: read once, then reused while it stays the same.
  await writeFile(path.join(run, 'summary.json'), JSON.stringify(runSummaryJson({ ...RUN, suiteName: 'killed after all' })));
  const named = async (): Promise<string | undefined> => (await listRuns(base, { cache, now: t0 + RUN_LIST_REUSE_MS + 2 })).find((r) => r.id === 'killed')?.suiteName;
  assert.equal(await named(), 'killed after all');
  assert.equal(cache.computed, 5);
  assert.equal(await named(), 'killed after all');
  assert.equal(cache.computed, 5);
  // Replaced (a new file, as runSummaryJson's writer renames one into place): read again.
  await writeFile(path.join(run, 'summary.tmp'), JSON.stringify(runSummaryJson({ ...RUN, suiteName: 'renamed' })));
  await rename(path.join(run, 'summary.tmp'), path.join(run, 'summary.json'));
  assert.equal(await named(), 'renamed');
  assert.equal(cache.computed, 6);
  // A run that is gone is forgotten, and listed no more.
  await rm(run, { recursive: true });
  assert.equal(await named(), undefined);
  assert.equal(cache.computed, 6);
});
