// Review fixes of the host debugging tools: export_bug_report holds the session for the whole export and
// leaves the agent's last observation alone, marks requests set_network_faults made; wait_for_condition reads
// requests at the normal poll; recordings see secrets wait_for_condition polls show, their length cap stop is
// tracked, and a recorder that did not stop at release resets the device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import path from 'node:path';
import { SHOP_APP, type FakeApp, type FakeAppSpec } from '@apollo-run/agent/testing';
import { HostRecordings } from './host-recording.js';
import { acquire, call, DEV_ENV, FAKE_MITMDUMP, indexOf, PASSWORD, refused, until, world, type Observed } from './test-support/host-world.js';

interface Reported {
  file: string;
  sections: string[];
  warnings: string[];
}
type Changed = Observed & { changes?: { added: string[]; moved: string[]; removed: string[]; full: boolean } };
type Waited = Observed & { matched: boolean; detail: string | null; elapsedMs: number };

const bannerApp = (): FakeAppSpec => ({
  appId: SHOP_APP,
  start: 'main',
  screens: {
    main: {
      render: (app) => [
        ...(app.data.banner ? [{ key: 'banner', className: 'android.widget.TextView', text: String(app.data.banner), bounds: { x: 0, y: 100, width: 1080, height: 100 } }] : []),
        { key: 'alpha', className: 'android.widget.Button', id: 'alpha', text: 'Alpha', bounds: { x: 60, y: 300, width: 960, height: 140 } },
        { key: 'gamma', className: 'android.widget.Button', id: 'gamma', text: 'Gamma', bounds: { x: 60, y: 700, width: 960, height: 140 } },
        ...(app.data.secret ? [{ key: 'code', className: 'android.widget.TextView', id: 'code', text: `Code ${PASSWORD}`, bounds: { x: 60, y: 900, width: 960, height: 100 } }] : []),
      ],
    },
  },
});

/** An upstream server (404 for /missing, else 200) and a world whose drivers proxy through a fake mitmdump. */
async function captured(t: Parameters<typeof world>[0], userConfig?: string): Promise<{ w: Awaited<ReturnType<typeof world>>; send: (method: string, p: string) => Promise<number>; host: string }> {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url?.startsWith('/missing') ? 404 : 200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let proxyPort: number | undefined;
  const w = await world(t, {}, {
    ...(userConfig !== undefined ? { userConfig } : {}),
    driver: (app: FakeApp) =>
      Object.assign(app, {
        attachProxy: async (o: { port: number }) => {
          proxyPort = o.port;
        },
        detachProxy: async () => {
          proxyPort = undefined;
        },
      }),
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env } } } },
  });
  const send = (method: string, p: string): Promise<number> =>
    new Promise((resolve) => {
      const u = new URL(base + p);
      const req = http.request({ host: '127.0.0.1', port: proxyPort, method, path: u.href, headers: { host: u.host } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', () => resolve(0));
      req.end();
    });
  return { w, send, host: new URL(base).host };
}

test('export_bug_report: requests a set_network_faults rule failed are marked injected, and the active rules are listed', async (t) => {
  const { w, send, host } = await captured(t, 'allow: [network-faults]\n');
  const session = await acquire(w, { app: SHOP_APP, captureNetwork: true });
  await call(w, 'set_network_faults', { session, rules: [{ match: `${host}/checkout`, method: 'POST', status: 500 }, { match: `${host}/feed`, drop: true, delayMs: 10 }] });
  assert.equal(await send('POST', '/checkout'), 500);
  assert.equal(await send('GET', '/missing'), 404);
  const { out } = await call<Reported>(w, 'export_bug_report', { session, title: 'Faults', file: 'faults.md' });
  assert.deepEqual(out.sections.filter((s) => /request|fault/i.test(s)), ['Failed requests', 'Network faults']);
  const md = await readFile(path.join(w.root, out.file), 'utf8');
  assert.match(md, /\| Time \| Method \| URL \| Status \| ms \| Faulted \|/);
  assert.match(md, /\| POST \| http:\/\/127\.0\.0\.1:\d+\/checkout \| 500 \| \d+ \| injected by set_network_faults \|/);
  assert.match(md, /\| GET \| http:\/\/127\.0\.0\.1:\d+\/missing \| 404 \| \d+ \| {2}\|/);
  assert.match(md, /failed because a set_network_faults rule made them fail/);
  assert.match(md, /- Rule 1: POST matching `127\.0\.0\.1:\d+\/checkout`: status 500/);
  assert.match(md, /- Rule 2: any method matching `127\.0\.0\.1:\d+\/feed`: delayed 10 ms, connection dropped/);
  await call(w, 'release_device', { session });
});

test('export_bug_report: its observation leaves the agent\'s last one: act_on_device indices and observe_device changes are as before the export', async (t) => {
  const w = await world(t, {}, { app: bannerApp });
  const session = await acquire(w);
  const { out: first } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const oldGamma = indexOf(first.observation.elements, 'Gamma');
  w.drivers[0]!.data.banner = 'New offer';
  await call(w, 'export_bug_report', { session, title: 'Banner', file: 'banner.md' });
  // The report saw the banner, the agent did not: an index only the new screen lists is refused.
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: oldGamma + 1 } } }, /not listed in the last observation/);
  const { out } = await call<Changed>(w, 'observe_device', { session, includeScreenshot: false, changes: true });
  assert.equal(out.changes?.full, false);
  assert.equal(out.changes?.added.length, 1, 'the banner is new to the agent');
  assert.match(out.changes!.added[0]!, /"New offer"/);
  assert.equal(indexOf(out.observation.elements, 'Gamma'), oldGamma + 1);
  await call(w, 'release_device', { session });
});

test('export_bug_report: holds the session for the whole export, so another call (or export) meanwhile is refused as busy with export_bug_report', async (t) => {
  let block: Promise<void> | undefined;
  let blocked = 0;
  let open: (() => void) | undefined;
  const w = await world(t, {}, {
    driver: (app) => {
      const stable = app.waitForStable.bind(app);
      Object.assign(app, {
        waitForStable: async (opts?: { signal?: AbortSignal }) => {
          if (block) {
            blocked++;
            await block;
          }
          return stable(opts);
        },
      });
    },
  });
  const session = await acquire(w);
  block = new Promise<void>((resolve) => {
    open = resolve;
  });
  const pending = call<Reported>(w, 'export_bug_report', { session, title: 'Held', file: 'held.md' });
  await until('the report\'s observation', () => blocked === 1);
  await refused(w, 'export_bug_report', { session, title: 'Again', file: 'again.md' }, /is busy with export_bug_report/);
  await refused(w, 'act_on_device', { session, action: { type: 'back' } }, /is busy/);
  block = undefined;
  open!();
  const { out } = await pending;
  assert.equal(out.file, '.apollo/reports/held.md');
  await call(w, 'observe_device', { session, includeScreenshot: false });
  await call(w, 'release_device', { session });
});

test('wait_for_condition request: the live flows are read at the normal poll (no 2 s restart cadence)', async (t) => {
  const { w, send } = await captured(t);
  const session = await acquire(w, { app: SHOP_APP, captureNetwork: true });
  setTimeout(() => void send('GET', '/api/soon'), 300).unref();
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, request: '/api/soon', timeoutS: 10 });
  assert.equal(out.matched, true);
  assert.ok(out.elapsedMs < 1500, `matched after ${out.elapsedMs} ms`);
  await call(w, 'release_device', { session });
});

test('record_screen: a secret value a wait_for_condition poll sees while recording marks the recording, even when the last observation shows none', async (t) => {
  let polls = 0;
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, {
    env: { APP_PASSWORD: PASSWORD },
    app: bannerApp,
    driver: (app) => {
      const observe = app.observe.bind(app);
      Object.assign(app, {
        startRecording: async (p: string) => writeFile(p, 'mp4'),
        stopRecording: async () => undefined,
        observe: async (signal?: AbortSignal) => {
          const obs = await observe(signal);
          // The secret is on screen at the first poll only; then the awaited element appears.
          if (app.data.secret && ++polls === 1) {
            app.data.secret = false;
            app.data.banner = 'Done';
          }
          return obs;
        },
      });
    },
  });
  const session = await acquire(w);
  await call(w, 'record_screen', { session, command: 'start' });
  w.drivers[0]!.data.secret = true;
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, element: 'Done', timeoutS: 5 });
  assert.equal(out.matched, true);
  assert.doesNotMatch(out.observation.elements, /Code/);
  const { out: stopped } = await call<{ warnings: string[] }>(w, 'record_screen', { session, command: 'stop' });
  assert.equal(stopped.warnings.length, 1);
  assert.match(stopped.warnings[0]!, /a secret value was on screen during this recording/);
  await call(w, 'release_device', { session });
});

test('record_screen: the length cap\'s driver stop is tracked: the next call waits for it, and is refused while it runs', async (t) => {
  let stops = 0;
  let finish: (() => void) | undefined;
  const w = await world(t, {}, {
    host: { pendingWaitMs: 50 },
    driver: (app) =>
      Object.assign(app, {
        startRecording: async (p: string) => writeFile(p, 'mp4'),
        stopRecording: async () => {
          stops++;
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        },
      }),
  });
  const session = await acquire(w);
  await call(w, 'record_screen', { session, command: 'start', maxDurationS: 1 });
  await until('the length cap', () => stops === 1);
  await refused(w, 'observe_device', { session, includeScreenshot: false }, /still running on the device \(record_screen stop at the length cap/);
  finish!();
  await call(w, 'observe_device', { session, includeScreenshot: false });
  await call(w, 'release_device', { session });
  assert.deepEqual(w.resets, [], 'the stop returned before release: no reset');
});

test('release: a recorder whose stop does not return in time resets the device it gives back', async (t) => {
  const saved = HostRecordings.stopTimeoutMs;
  HostRecordings.stopTimeoutMs = 50;
  t.after(() => {
    HostRecordings.stopTimeoutMs = saved;
  });
  let finish: (() => void) | undefined;
  const w = await world(t, {}, {
    driver: (app) =>
      Object.assign(app, {
        startRecording: async (p: string) => writeFile(p, 'mp4'),
        stopRecording: () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      }),
  });
  const session = await acquire(w);
  await call(w, 'record_screen', { session, command: 'start' });
  await call(w, 'release_device', { session });
  assert.deepEqual(w.resets, [w.drivers[0]], 'the recorder may still run: the device is reset');
  finish!();
});
