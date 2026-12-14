// Live progress (`/api/progress`, `/api/events`) against real temp dirs, written the way the CLI
// sink writes events.jsonl: a line at a time, while the run has no summary.json yet.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runSummaryJson } from '@appolo/runner';
import { parseLiveEvent, parseProgress, parseRunList, type TestProgressEvent } from './app/model.js';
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
async function liveRun(name: string): Promise<string> {
  const run = path.join(dir, name);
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
  assert.deepEqual(JSON.parse((await get(server.port, '/api/progress?run=empty')).body), { complete: false, tests: [] });
});

test('a step that finishes reaches the stream within 2 seconds; the stream starts with the whole state', async () => {
  const run = await liveRun('live-step');
  const s = await stream(server.port, '/api/events?run=live-step');
  try {
    await s.until(() => s.progress().length >= 3, 'the first events');
    assert.deepEqual(s.events[0], { event: 'run-updated', data: '{"complete":false}', at: s.events[0]!.at });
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
    await s.until(() => s.events.some((e) => e.event === 'run-updated' && e.data === '{"complete":true}'), 'run-updated');
    const runs = parseRunList(JSON.parse((await get(server.port, '/api/runs')).body));
    const done = runs.find((r) => r.id === 'live-done')!;
    assert.equal(done.inProgress, undefined);
    assert.equal(done.suiteName, 'done');
  } finally {
    s.close();
  }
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
