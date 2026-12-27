// `export_bug_report`: the host session as one Markdown bug report under .apollo/reports/, masked,
// never outside the reports directory and never over a file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SHOP_APP, type FakeApp } from '@apollo-run/agent/testing';
import { fenced, slugOf } from './host-report.js';
import {
  acquire, APP_PID, call, DEV_ENV, EMAIL, FAKE_MITMDUMP, fakeLogs, indexOf, logLine, PASSWORD, refused, until, world, type CallResult, type Observed,
} from './test-support/host-world.js';

interface Reported {
  session: string;
  file: string;
  screenshot: string | null;
  sections: string[];
  warnings: string[];
}

const recorder = (app: FakeApp): void => {
  Object.assign(app, {
    startRecording: async (p: string) => writeFile(p, 'mp4'),
    stopRecording: async () => undefined,
  });
};

const today = (): string => new Date().toISOString().slice(0, 10);

test('slugOf and fenced', () => {
  assert.equal(slugOf('Cart crashes on "Pay"!'), 'cart-crashes-on-pay');
  assert.equal(slugOf('***'), 'report');
  assert.equal(slugOf('x'.repeat(100)).length, 60);
  assert.equal(fenced('a'), '```\na\n```');
  assert.equal(fenced('a ``` b ````', 'yaml'), '`````yaml\na ``` b ````\n`````');
});

test('export_bug_report: after a crash the report holds the device, steps, crash stack, log errors, recordings, screenshot and test YAML, and no secret', async (t) => {
  const logs = fakeLogs(logLine(APP_PID, 'I', 'Shop', 'started'));
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, {
    env: { APP_PASSWORD: PASSWORD },
    driver: (app) => {
      logs.decorate(app);
      recorder(app);
    },
  });
  const session = await acquire(w);
  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const el = obs.observation.elements;
  await call(w, 'record_screen', { session, command: 'start' });
  await call(w, 'act_on_device', { session, action: { type: 'input_text', text: EMAIL, target: { index: indexOf(el, 'Email') } } });
  await call(w, 'act_on_device', { session, action: { type: 'input_text', text: PASSWORD, target: { index: indexOf(el, 'Password') } } });
  await call(w, 'act_on_device', { session, action: { type: 'tap', target: { index: indexOf(el, 'Log in') } } });
  await call(w, 'record_screen', { session, command: 'stop' });
  await logs.append(
    logLine(APP_PID, 'W', 'Auth', `retrying login password=${PASSWORD} for ${EMAIL}`) +
      logLine(APP_PID, 'E', 'Auth', `token ${PASSWORD} rejected`) +
      logLine(APP_PID, 'D', 'Shop', 'debug noise') +
      logLine(999, 'E', 'OtherApp', 'not ours') +
      logLine(APP_PID, 'E', 'AndroidRuntime', 'FATAL EXCEPTION: main') +
      logLine(APP_PID, 'E', 'AndroidRuntime', `Process: ${SHOP_APP}, PID: ${APP_PID}`) +
      logLine(APP_PID, 'E', 'AndroidRuntime', 'java.lang.IllegalStateException: cart is null') +
      logLine(APP_PID, 'E', 'AndroidRuntime', '\tat com.example.shop.Cart.total(Cart.kt:42)'),
  );
  // The agent's own `since: last_logs` mark is not moved by the report.
  await call(w, 'get_app_logs', { session, since: 'session' });
  await logs.append(logLine(APP_PID, 'E', 'Shop', 'after the logs call'));

  const leaks = (r: CallResult | string): boolean => (typeof r === 'string' ? r : JSON.stringify(r)).includes(PASSWORD);
  const { out, result } = await call<Reported>(w, 'export_bug_report', { session, title: 'Cart crashes after sign in' });
  assert.equal(out.file, `.apollo/reports/${today()}-cart-crashes-after-sign-in.md`);
  assert.equal(out.screenshot, `.apollo/reports/${today()}-cart-crashes-after-sign-in-final.png`);
  assert.deepEqual(out.sections, ['Device and app', 'Steps', 'Crashes', 'Warnings and errors in the log', 'Recordings', 'Final screen', 'Test']);
  assert.ok(!leaks(result));
  const md = await readFile(path.join(w.root, out.file), 'utf8');
  assert.ok(!leaks(md), md);
  assert.match(md, /^# Cart crashes after sign in\n/);
  assert.match(md, /- Device: Pixel \(android emulator, OS 14, id emulator-5554\)/);
  assert.match(md, new RegExp(`- App: ${SHOP_APP.replace(/\./g, '\\.')}`));
  assert.match(md, /1\. Type "ada@example\.com" in the "Email" field\n2\. Type "\*\*\*" in the "Password" field\n3\. Tap the "Log in" button/);
  assert.match(md, /### Crash 1\n\n```\n.*FATAL EXCEPTION[\s\S]*cart is null[\s\S]*Cart\.kt:42/);
  assert.match(md, /retrying login password=\*\*\*/);
  assert.match(md, /token \*\*\* rejected/);
  assert.doesNotMatch(md, /debug noise|not ours|started/);
  assert.match(md, new RegExp(`- \\.apollo/recordings/${session}-1\\.mp4 \\(\\d+ s, stopped by stop\\)`));
  assert.match(md, /!\[Final screen\]\(\d{4}-\d\d-\d\d-cart-crashes-after-sign-in-final\.png\)/);
  assert.match(md, /```yaml\n# Recorded from a host-agent session by save_as_test[\s\S]*name: Cart crashes after sign in[\s\S]*- Tap the "Log in" button\n```/);
  assert.ok(out.warnings.some((x) => /^test: step 2: the typed text held a secret value/.test(x)), out.warnings.join('\n'));
  const png = await readFile(path.join(w.root, out.screenshot!));
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  const { out: rest } = await call<{ lines: string[] }>(w, 'get_app_logs', { session, since: 'last_read' });
  assert.deepEqual(rest.lines.map((l) => l.replace(/^.*: /, '')), ['after the logs call']);

  // The same title again: the next free name, nothing replaced.
  const { out: second } = await call<Reported>(w, 'export_bug_report', { session, title: 'Cart crashes after sign in' });
  assert.equal(second.file, `.apollo/reports/${today()}-cart-crashes-after-sign-in-2.md`);
  assert.equal(await readFile(path.join(w.root, out.file), 'utf8'), md);
  await call(w, 'release_device', { session });
});

test('export_bug_report: an existing file is refused and left unchanged; paths outside the reports directory are refused', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const reports = path.join(w.root, '.apollo', 'reports');
  await mkdir(path.join(reports, 'bugs'), { recursive: true });
  await writeFile(path.join(reports, 'bugs', 'cart.md'), 'mine');
  await refused(w, 'export_bug_report', { session, title: 'Cart', file: 'bugs/cart.md' }, /exists; export_bug_report never replaces a file/);
  assert.equal(await readFile(path.join(reports, 'bugs', 'cart.md'), 'utf8'), 'mine');
  assert.deepEqual(await readdir(path.join(reports, 'bugs')), ['cart.md'], 'no screenshot either');
  // Its screenshot's name taken: refused too.
  await writeFile(path.join(reports, 'shot-final.png'), 'png');
  await refused(w, 'export_bug_report', { session, title: 'Shot', file: 'shot.md' }, /or its screenshot exists/);
  await assert.rejects(stat(path.join(reports, 'shot.md')), /ENOENT/);
  for (const file of ['../escape.md', '/tmp/abs.md', 'a/../../b.md', 'notes.txt', '.hidden/x.md', 'x#1.md']) {
    await refused(w, 'export_bug_report', { session, title: 'x', file }, /relative \.md path inside the reports directory/);
  }
  // Nothing recorded yet: the report still writes, without a test.
  const { out } = await call<Reported>(w, 'export_bug_report', { session, title: 'Empty', file: 'bugs/empty.md' });
  assert.equal(out.file, '.apollo/reports/bugs/empty.md');
  assert.ok(!out.sections.includes('Test'));
  assert.ok(out.warnings.some((x) => /no device log/.test(x)), out.warnings.join('\n'));
  assert.match(await readFile(path.join(w.root, out.file), 'utf8'), /No step was recorded/);
  await call(w, 'release_device', { session });
});

test('export_bug_report: a reports directory linked outside the workspace is refused', async (t) => {
  const w = await world(t);
  const outside = await mkdtemp(path.join(tmpdir(), 'apollo-report-out-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, path.join(w.root, '.apollo', 'reports'));
  const session = await acquire(w);
  await refused(w, 'export_bug_report', { session, title: 'x' }, /must stay inside/);
  assert.deepEqual(await readdir(outside), []);
  await call(w, 'release_device', { session });
});

test('export_bug_report: a screen showing a secret value saves no screenshot', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD } });
  const session = await acquire(w);
  w.drivers[0]!.fields.email = PASSWORD;
  const { out } = await call<Reported>(w, 'export_bug_report', { session, title: 'Secret on screen' });
  assert.equal(out.screenshot, null);
  assert.ok(out.warnings.some((x) => /no final screenshot: .*shows a secret value/.test(x)), out.warnings.join('\n'));
  const md = await readFile(path.join(w.root, out.file), 'utf8');
  assert.ok(!md.includes(PASSWORD));
  assert.deepEqual((await readdir(path.join(w.root, '.apollo', 'reports'))).filter((n) => n.endsWith('.png')), []);
  await call(w, 'release_device', { session });
});

test('export_bug_report: a captureNetwork session lists its failed requests, redacted', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url?.startsWith('/missing') ? 404 : 200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let proxyPort: number | undefined;
  const fetchVia = (p: string): Promise<void> =>
    new Promise((resolve, reject) => {
      const u = new URL(base + p);
      const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: u.href, headers: { host: u.host } }, (res) => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('error', reject);
      req.end();
    });
  const w = await world(t, {}, {
    driver: (app) => Object.assign(app, {
      attachProxy: async (o: { port: number }) => {
        proxyPort = o.port;
      },
      detachProxy: async () => {
        proxyPort = undefined;
      },
    }),
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env } } } },
  });
  const session = await acquire(w, { app: SHOP_APP, captureNetwork: true });
  await fetchVia('/ok');
  await fetchVia('/missing?access_token=s3cr3tvalue');
  const { out } = await call<Reported>(w, 'export_bug_report', { session, title: 'Missing', file: 'missing.md' });
  assert.ok(out.sections.includes('Failed requests'));
  const md = await readFile(path.join(w.root, out.file), 'utf8');
  assert.match(md, /\| GET \| http:\/\/127\.0\.0\.1:\d+\/missing\?access_token=\*\*\* \| 404 \|/);
  assert.doesNotMatch(md, /\/ok|s3cr3tvalue/);
  assert.doesNotMatch(md, /HTTPS/);
  // After an HTTPS connection, the report says those requests were never recorded.
  const target = new URL(base).host;
  await new Promise<void>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target });
    req.on('connect', (_res, socket) => {
      socket.destroy();
      resolve();
    });
    req.on('error', reject);
    req.end();
  });
  const { out: again } = await call<Reported>(w, 'export_bug_report', { session, title: 'Missing', file: 'again.md' });
  const report = await readFile(path.join(w.root, again.file), 'utf8');
  assert.match(report, /## Failed requests[\s\S]*HTTPS is not captured: [^\n]*\(1 connection\)/);
  await call(w, 'release_device', { session });
});

test('export_bug_report: a session with no app gets a Crashes section saying they were left out; one with no log capture says none was captured', async (t) => {
  const logs = fakeLogs(logLine(APP_PID, 'E', 'AndroidRuntime', 'FATAL EXCEPTION: main'));
  const w = await world(t, {}, { noEnv: true, userConfig: 'allow: [leave-app]\n', driver: logs.decorate });
  const session = await acquire(w, {});
  const { out } = await call<Reported>(w, 'export_bug_report', { session, title: 'No app', file: 'no-app.md' });
  assert.ok(out.sections.includes('Crashes'));
  assert.ok(!out.sections.includes('Warnings and errors in the log'));
  const md = await readFile(path.join(w.root, out.file), 'utf8');
  assert.match(md, /## Crashes\n\nLeft out: the session has no app/);
  assert.match(md, /- App: none \(the session has no app\)/);
  assert.doesNotMatch(md, /FATAL EXCEPTION/);
  assert.ok(out.warnings.some((x) => /the session has no app: its log lines and crashes are left out/.test(x)), out.warnings.join('\n'));
  await call(w, 'release_device', { session });

  const w2 = await world(t);
  const s2 = await acquire(w2);
  const { out: bare } = await call<Reported>(w2, 'export_bug_report', { session: s2, title: 'No log', file: 'no-log.md' });
  assert.match(await readFile(path.join(w2.root, bare.file), 'utf8'), /## Crashes\n\nNo device log was captured\./);
  await call(w2, 'release_device', { session: s2 });
});

test('export_bug_report: leaves the agent\'s logs mark (since: last_logs) as it was', async (t) => {
  const logs = fakeLogs(logLine(APP_PID, 'E', 'Shop', 'first'));
  const w = await world(t, {}, { driver: logs.decorate });
  const session = await acquire(w);
  // No logs call yet: the report reads the log, and last_logs still returns everything since the session began.
  await call(w, 'export_bug_report', { session, title: 'Marks', file: 'marks-1.md' });
  const { out: all } = await call<{ lines: string[] }>(w, 'get_app_logs', { session, since: 'last_read' });
  assert.deepEqual(all.lines.map((l) => l.replace(/^.*: /, '')), ['first']);
  await logs.append(logLine(APP_PID, 'E', 'Shop', 'second'));
  await call(w, 'export_bug_report', { session, title: 'Marks', file: 'marks-2.md' });
  const { out: rest } = await call<{ lines: string[] }>(w, 'get_app_logs', { session, since: 'last_read' });
  assert.deepEqual(rest.lines.map((l) => l.replace(/^.*: /, '')), ['second']);
  await call(w, 'release_device', { session });
});

test('export_bug_report: a default name another export takes meanwhile moves on to the next; a given one is refused', async (t) => {
  let race: string | undefined;
  const w = await world(t, {}, {
    driver: (app) => {
      const observe = app.observe.bind(app);
      Object.assign(app, {
        observe: async (signal?: AbortSignal) => {
          if (race) {
            await writeFile(race, 'another export');
            race = undefined;
          }
          return observe(signal);
        },
      });
    },
  });
  const session = await acquire(w);
  const reports = path.join(w.root, '.apollo', 'reports');
  race = path.join(reports, `${today()}-race.md`);
  await mkdir(reports, { recursive: true });
  const { out } = await call<Reported>(w, 'export_bug_report', { session, title: 'Race' });
  assert.equal(out.file, `.apollo/reports/${today()}-race-2.md`);
  assert.equal(out.screenshot, `.apollo/reports/${today()}-race-2-final.png`);
  assert.equal(await readFile(path.join(reports, `${today()}-race.md`), 'utf8'), 'another export');
  assert.match(await readFile(path.join(w.root, out.file), 'utf8'), new RegExp(`!\\[Final screen\\]\\(${today()}-race-2-final\\.png\\)`));
  assert.deepEqual((await readdir(reports)).filter((n) => n.endsWith('.png')), [`${today()}-race-2-final.png`], 'the first name\'s screenshot was removed');

  race = path.join(reports, 'given.md');
  await refused(w, 'export_bug_report', { session, title: 'Race', file: 'given.md' }, /given\.md or its screenshot exists; export_bug_report never replaces a file/);
  assert.equal(await readFile(path.join(reports, 'given.md'), 'utf8'), 'another export');
  await assert.rejects(stat(path.join(reports, 'given-final.png')), /ENOENT/);
  await call(w, 'release_device', { session });
});

test('export_bug_report: refused as busy while another call of the session runs, before any directory is made', async (t) => {
  let started: (() => void) | undefined;
  let starts = 0;
  const w = await world(t, {}, {
    driver: (app) =>
      Object.assign(app, {
        startRecording: async (p: string) => {
          await writeFile(p, 'mp4');
          await new Promise<void>((resolve) => {
            started = resolve;
            starts++;
          });
        },
        stopRecording: async () => undefined,
      }),
  });
  const session = await acquire(w);
  const pending = call(w, 'record_screen', { session, command: 'start' });
  await until('the driver start', () => starts === 1);
  await refused(w, 'export_bug_report', { session, title: 'Busy' }, /is busy with record_screen start; wait for it, then export_bug_report/);
  await assert.rejects(stat(path.join(w.root, '.apollo', 'reports')), /ENOENT/);
  started!();
  await pending;
  await call(w, 'release_device', { session });
});
