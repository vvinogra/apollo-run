// wait_for_condition and observe { changes } (openspec extend-host-debugging: "Host wait for a condition",
// "Host observation changes").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { SHOP_APP, type FakeAppSpec } from '@apollo-run/agent/testing';
import { changedElements, elementChanges, elementLines, pollUntil, waitCondition } from './host-wait.js';
import {
  acquire,
  APP_PID,
  call,
  DEV_ENV,
  FAKE_MITMDUMP,
  fakeLogs,
  indexOf,
  logLine,
  PASSWORD,
  refused,
  text,
  world,
  type Acted,
  type Observed,
} from './test-support/host-world.js';

type Waited = Observed & { matched: boolean; condition: string; detail: string | null; elapsedMs: number };
type Changed = Observed & { changes?: { added: string[]; moved: string[]; removed: string[]; full: boolean } };

const later = (ms: number, fn: () => unknown): void => {
  setTimeout(() => void fn(), ms).unref();
};

test('wait_for_condition element: a toast that appears after a delay is matched, with the element and the time it took', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const app = w.drivers[0]!;
  later(1200, () => (app.data.error = 'Payment failed'));
  const { out, result } = await call<Waited>(w, 'wait_for_condition', { session, element: 'payment FAILED', timeoutS: 10 });
  assert.equal(out.matched, true);
  assert.equal(out.condition, 'element "payment FAILED"');
  assert.match(out.detail ?? '', /^\[\d+\] .*"Payment failed".*id="error_banner"/);
  assert.ok(out.elapsedMs >= 1000 && out.elapsedMs < 9000, `elapsed ${out.elapsedMs}`);
  assert.match(out.observation.elements, /Payment failed/);
  assert.equal(out.screenshot, null);
  assert.equal(result.content.filter((c) => c.type === 'image').length, 0);
  // The observation is the session's latest: act can name its indices.
  const { out: acted } = await call<Acted>(w, 'act_on_device', { session, action: { type: 'tap', target: { index: indexOf(out.observation.elements, 'Payment failed') } } });
  assert.equal(acted.error, null);
  await call(w, 'release_device', { session });
});

test('wait_for_condition: a condition that never holds returns not matched after the timeout, with a fresh observation, and is no error', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const started = Date.now();
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, element: 'Never shown', timeoutS: 1, includeScreenshot: true });
  assert.equal(out.matched, false);
  assert.equal(out.detail, null);
  assert.ok(out.elapsedMs >= 1000 && Date.now() - started >= 1000, `elapsed ${out.elapsedMs}`);
  assert.match(out.observation.elements, /Log in/);
  assert.equal(out.observation.seq, 1);
  assert.equal(out.screenshot?.sent, true);
  await call(w, 'release_device', { session });
});

test('wait_for_condition gone: matched once no element holds the text', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const app = w.drivers[0]!;
  app.data.pending = true;
  later(700, () => (app.data.error = 'Wrong email or password'));
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Signing in', timeoutS: 10 });
  assert.equal(out.matched, true);
  assert.match(out.detail ?? '', /^gone: .*Signing in/);
  assert.doesNotMatch(out.observation.elements, /Signing in/);
  // Already gone: matched at once.
  const { out: again } = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Signing in', timeoutS: 5 });
  assert.equal(again.matched, true);
  assert.ok(again.elapsedMs < 1000);
  await call(w, 'release_device', { session });
});

test('wait_for_condition gone: one reading without the element is not enough (a list caught while it reloads)', async (t) => {
  let blank = false;
  const w = await world(t, {}, {
    driver: (app) => {
      const observe = app.observe.bind(app);
      return Object.assign(app, {
        observe: async (signal?: AbortSignal) => {
          const obs = await observe(signal);
          if (!blank) return obs;
          blank = false;
          return { ...obs, hierarchy: [] };
        },
      });
    },
  });
  const session = await acquire(w);
  blank = true;
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Log in', timeoutS: 1 });
  assert.equal(out.matched, false);
  await call(w, 'release_device', { session });
});

test('wait_for_condition gone: an element absent from a screen read only in part is not gone', async (t) => {
  let part = true;
  const w = await world(t, {}, {
    driver: (app) => {
      const observe = app.observe.bind(app);
      return Object.assign(app, { observe: async (signal?: AbortSignal) => ({ ...(await observe(signal)), ...(part ? { hierarchyTruncated: true } : {}) }) });
    },
  });
  const session = await acquire(w);
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Never shown', timeoutS: 1 });
  assert.equal(out.matched, false);
  assert.equal(out.detail, 'cannot tell whether it is gone: the screen was read only in part');
  // Seen on the part that was read: an ordinary miss, with nothing to say.
  const { out: shown } = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Sign in', timeoutS: 1 });
  assert.deepEqual([shown.matched, shown.detail], [false, null]);
  // Once the screen is read whole, it is gone.
  later(500, () => (part = false));
  const { out: whole } = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Never shown', timeoutS: 10 });
  assert.equal(whole.matched, true);
  assert.ok(whole.elapsedMs >= 400, `elapsed ${whole.elapsedMs}`);
  await call(w, 'release_device', { session });
});

test('wait_for_condition gone: a screen with no element is no reading of it', async (t) => {
  let empty = false;
  const w = await world(t, {}, {
    driver: (app) => {
      const observe = app.observe.bind(app);
      return Object.assign(app, { observe: async (signal?: AbortSignal) => ({ ...(await observe(signal)), ...(empty ? { hierarchy: [] } : {}) }) });
    },
  });
  const session = await acquire(w);
  empty = true;
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Log in', timeoutS: 1 });
  assert.equal(out.matched, false);
  assert.equal(out.detail, 'cannot tell whether it is gone: no element was read from the screen');
  later(500, () => (empty = false));
  const { out: read } = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Never shown', timeoutS: 10 });
  assert.equal(read.matched, true);
  assert.ok(read.elapsedMs >= 400, `elapsed ${read.elapsedMs}`);
  await call(w, 'release_device', { session });
});

test('wait_for_condition log: a line of the app written after the wait began, masked; earlier and other apps\' lines do not count', async (t) => {
  const logs = fakeLogs(logLine(APP_PID, 'I', 'Shop', 'checkout done before'));
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD }, driver: logs.decorate });
  const session = await acquire(w);
  const { out: before } = await call<Waited>(w, 'wait_for_condition', { session, log: 'checkout done', timeoutS: 1 });
  assert.equal(before.matched, false, 'a line from before the wait does not count');
  later(800, () => logs.append(logLine(999, 'I', 'Other', 'checkout done elsewhere')));
  later(1500, () => logs.append(logLine(APP_PID, 'I', 'Shop', `checkout done password=${PASSWORD}`)));
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, log: 'Checkout Done', timeoutS: 10 });
  assert.equal(out.matched, true);
  assert.match(out.detail ?? '', /Shop: checkout done password=\*\*\*/);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(PASSWORD));
  assert.ok(out.elapsedMs >= 1200, `elapsed ${out.elapsedMs}`);
  // A secret value is never matched: the line is compared masked.
  later(300, () => logs.append(logLine(APP_PID, 'I', 'Shop', `typed ${PASSWORD}`)));
  const { out: probe } = await call<Waited>(w, 'wait_for_condition', { session, log: PASSWORD, timeoutS: 1 });
  assert.equal(probe.matched, false);
  await call(w, 'release_device', { session });
});

test('wait_for_condition request: a captured request after a delay is matched; without captureNetwork the wait is refused and says how to turn it on', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let proxyPort: number | undefined;
  const fetchVia = (p: string): Promise<void> =>
    new Promise((resolve, reject) => {
      const u = new URL(base + p);
      const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'POST', path: u.href, headers: { host: u.host } }, (res) => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('error', reject);
      req.end();
    });
  const w = await world(t, {}, {
    driver: (app) =>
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
  const plain = await acquire(w);
  await refused(w, 'wait_for_condition', { session: plain, request: '/api/pay' }, /captureNetwork: true \(Android, or iOS with the user's ios-network-capture opt-in; needs mitmdump\)/);
  await call(w, 'release_device', { session: plain });

  const { out: acquired } = await call<{ session: string }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  const session = acquired.session;
  await fetchVia('/api/pay?token=s3cr3tvalue&before=1');
  // Retried until the device proxy is set.
  later(1000, async () => {
    for (let i = 0; i < 50; i++) {
      if (proxyPort !== undefined && (await fetchVia('/api/pay?token=s3cr3tvalue').then(() => true, () => false))) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, request: '/API/pay', timeoutS: 20 });
  assert.equal(out.matched, true);
  assert.match(out.detail ?? '', /^POST http:\/\/127\.0\.0\.1:\d+\/api\/pay\?token=\*\*\* 200$/);
  assert.doesNotMatch(out.detail ?? '', /before=1/, 'a request from before the wait does not count');
  assert.doesNotMatch(JSON.stringify(out), /s3cr3tvalue/);
  await call(w, 'release_device', { session });
});

test('wait_for_condition takes exactly one condition', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await refused(w, 'wait_for_condition', { session }, /exactly one condition .*none was given/);
  await refused(w, 'wait_for_condition', { session, element: 'a', gone: 'b' }, /exactly one condition .*element and gone/);
  const big = await w.client.callTool({ name: 'wait_for_condition', arguments: { session, element: 'a', timeoutS: 61 } });
  assert.equal(big.isError, true, text(big));
  await call(w, 'release_device', { session });
});

test('observe_device changes: one element that appears is listed as added, nothing removed, and act_on_device can name its index', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const { out: first } = await call<Changed>(w, 'observe_device', { session, includeScreenshot: false, changes: true });
  assert.deepEqual(first.changes, { added: [], moved: [], removed: [], full: true }, 'no previous observation: the whole list');
  assert.match(first.observation.elements, /Log in/);
  const app = w.drivers[0]!;
  app.data.error = 'Wrong email or password';
  const { out } = await call<Changed>(w, 'observe_device', { session, includeScreenshot: false, changes: true });
  assert.equal(out.changes?.full, false);
  assert.equal(out.changes?.added.length, 1);
  assert.match(out.changes!.added[0]!, /^\[\d+\] .*"Wrong email or password"/);
  assert.deepEqual(out.changes?.removed, []);
  assert.deepEqual(out.changes?.moved, [], 'appended last: no index changed');
  // The list's header stays; of its element lines only the added one; a note on the rest.
  assert.match(out.observation.elements, /^Platform: Android\nApp in foreground: .*\n[\s\S]*Elements:\n/);
  assert.deepEqual(elementLines(out.observation.elements), [out.changes!.added[0]]);
  assert.match(out.observation.elements, /\(changes only: \d+ unchanged elements not repeated/);
  const { out: acted } = await call<Acted>(w, 'act_on_device', { session, action: { type: 'tap', target: { index: indexOf(out.observation.elements, 'Wrong email') } } });
  assert.equal(acted.error, null);
  // Without changes, observe is as before.
  const { out: plain } = await call<Changed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(plain.changes, undefined);
  assert.match(plain.observation.elements, /Log in[\s\S]*Wrong email/);
  await call(w, 'release_device', { session });
});

test('observe_device changes: a new screen returns the full element list and says so', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await call(w, 'observe_device', { session, includeScreenshot: false });
  w.drivers[0]!.goTo('home');
  const { out } = await call<Changed>(w, 'observe_device', { session, includeScreenshot: false, changes: true });
  assert.equal(out.changes?.full, true);
  assert.deepEqual(out.changes?.added, []);
  assert.ok(out.changes!.removed.some((l) => /"Log in"/.test(l) && !/^\[/.test(l)), 'removed lines carry no stale index');
  assert.match(out.observation.elements, /App in foreground[\s\S]*Start shopping/);
  await call(w, 'release_device', { session });
});

test('elementChanges compares lines without their index, as multisets, and lists the kept lines whose index changed', () => {
  const before = ['[1] Button "A" @(0,0,1,1)', '[2] Text "B" @(0,2,1,1)', '[3] Text "B" @(0,2,1,1)', '[4] Text "C" @(0,4,1,1)'];
  assert.deepEqual(elementChanges(before, [...before, '[7] Text "D" @(0,6,1,1)']), { added: ['[7] Text "D" @(0,6,1,1)'], moved: [], removed: [], full: false });
  assert.deepEqual(elementChanges(before, ['[1] Button "A" @(0,0,1,1)', '[3] Text "B" @(0,2,1,1)', '[5] Text "B" @(0,2,1,1)', '[6] Text "C" @(0,4,1,1)', '[7] Text "D" @(0,6,1,1)']), {
    added: ['[7] Text "D" @(0,6,1,1)'],
    moved: ['[5] Text "B" @(0,2,1,1)', '[6] Text "C" @(0,4,1,1)'],
    removed: [],
    full: false,
  });
  assert.deepEqual(elementChanges(before, ['[1] Button "A" @(0,0,1,1)', '[4] Text "C" @(0,4,1,1)']), { added: [], moved: [], removed: ['Text "B" @(0,2,1,1)', 'Text "B" @(0,2,1,1)'], full: false });
  assert.equal(elementChanges(before, ['[9] Text "X" @(0,0,1,1)', '[10] Text "Y" @(0,0,1,1)']).full, true);
  assert.deepEqual(elementLines('Platform: Android\nElements:\n[1] Text "a" @(0,0,1,1)\n(3 more elements not listed)'), ['[1] Text "a" @(0,0,1,1)']);
  const list = 'Platform: Android\nElements:\n[1] Text "a" @(0,0,1,1)\n[2] Text "b" @(0,2,1,1)\n[3] Text "c" @(0,4,1,1)\n(3 more elements not listed)';
  assert.equal(
    changedElements(list, { added: ['[3] Text "c" @(0,4,1,1)'], moved: [], removed: [], full: false }),
    'Platform: Android\nElements:\n[3] Text "c" @(0,4,1,1)\n(3 more elements not listed)\n(changes only: 2 unchanged elements not repeated, at the indices the previous observation gave them)',
  );
});

/** A screen of two buttons; app.data.banner puts a banner before them (renumbering them), app.data.secret shows a code holding the password. */
const bannerApp = (): FakeAppSpec => ({
  appId: SHOP_APP,
  start: 'main',
  screens: {
    main: {
      render: (app) => [
        ...(app.data.banner ? [{ key: 'banner', className: 'android.widget.TextView', text: String(app.data.banner), bounds: { x: 0, y: 100, width: 1080, height: 100 } }] : []),
        { key: 'alpha', className: 'android.widget.Button', id: 'alpha', text: 'Alpha', bounds: { x: 60, y: 300, width: 960, height: 140 } },
        { key: 'beta', className: 'android.widget.Button', id: 'beta', text: 'Beta', bounds: { x: 60, y: 500, width: 960, height: 140 } },
        { key: 'gamma', className: 'android.widget.Button', id: 'gamma', text: 'Gamma', bounds: { x: 60, y: 700, width: 960, height: 140 } },
        ...(app.data.secret ? [{ key: 'code', className: 'android.widget.TextView', id: 'code', text: `Code ${PASSWORD}`, bounds: { x: 60, y: 900, width: 960, height: 100 } }] : []),
      ],
    },
  },
});

test('observe_device changes: an element inserted before the others lists them again under their new index (moved), and act_on_device on it taps the right one', async (t) => {
  const w = await world(t, {}, { app: bannerApp });
  const session = await acquire(w);
  const { out: first } = await call<Changed>(w, 'observe_device', { session, includeScreenshot: false });
  const oldBeta = indexOf(first.observation.elements, 'Beta');
  const app = w.drivers[0]!;
  app.data.banner = 'New offer';
  const { out } = await call<Changed>(w, 'observe_device', { session, includeScreenshot: false, changes: true });
  assert.equal(out.changes?.full, false);
  assert.equal(out.changes?.added.length, 1);
  assert.match(out.changes!.added[0]!, /"New offer"/);
  assert.ok(out.changes!.moved.some((l) => /"Beta"/.test(l)), out.changes!.moved.join('\n'));
  const newBeta = indexOf(out.observation.elements, 'Beta');
  assert.notEqual(newBeta, oldBeta, 'the hierarchy was renumbered');
  const { out: acted } = await call<Acted>(w, 'act_on_device', { session, action: { type: 'tap', target: { index: newBeta } } });
  assert.equal(acted.error, null);
  const tap = app.performed.at(-1);
  assert.ok(tap?.type === 'tap' && tap.target.y >= 500 && tap.target.y < 640, `tapped Beta: ${JSON.stringify(tap)}`);
  await call(w, 'release_device', { session });
});

test('wait_for_condition element and gone: a secret value on screen is never matched, and appears in neither condition nor detail', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD }, app: bannerApp });
  const session = await acquire(w);
  w.drivers[0]!.data.secret = true;
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, element: PASSWORD, timeoutS: 1 });
  assert.equal(out.matched, false);
  assert.equal(out.detail, null);
  assert.equal(out.condition, 'element "***"');
  assert.doesNotMatch(JSON.stringify(out), new RegExp(PASSWORD));
  const { out: gone } = await call<Waited>(w, 'wait_for_condition', { session, gone: PASSWORD, timeoutS: 1 });
  assert.equal(gone.matched, true, 'masked, no element holds it');
  assert.equal(gone.detail, null);
  assert.equal(gone.condition, 'gone "***"');
  assert.doesNotMatch(JSON.stringify(gone), new RegExp(PASSWORD));
  // The masked text itself still matches the element.
  const { out: masked } = await call<Waited>(w, 'wait_for_condition', { session, element: 'Code ***', timeoutS: 1 });
  assert.equal(masked.matched, true);
  assert.match(masked.detail ?? '', /^\[\d+\] .*Code \*\*\*/);
  await call(w, 'release_device', { session });
});

test('wait_for_condition element: an element the list leaves out is not matched (its index would be refused by act_on_device)', async (t) => {
  const rows = (): FakeAppSpec => ({
    appId: SHOP_APP,
    start: 'list',
    screens: {
      list: {
        render: () => Array.from({ length: 209 }, (_, i) => ({
          key: `row${i}`,
          className: 'android.widget.TextView',
          text: i === 208 ? 'Hidden footer' : `Row ${i}`,
          bounds: { x: 0, y: 300 + i * 8, width: 1080, height: 8 },
        })),
      },
    },
  });
  const w = await world(t, {}, { app: rows });
  const session = await acquire(w);
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, element: 'Hidden footer', timeoutS: 1 });
  assert.ok(out.observation.omitted > 0, 'the list is cut');
  assert.equal(out.matched, false);
  const { out: listed } = await call<Waited>(w, 'wait_for_condition', { session, element: 'Row 3', timeoutS: 1 });
  assert.equal(listed.matched, true);
  const { out: acted } = await call<Acted>(w, 'act_on_device', { session, action: { type: 'tap', target: { index: Number(/^\[(\d+)\]/.exec(listed.detail ?? '')![1]) } } });
  assert.equal(acted.error, null);
  await call(w, 'release_device', { session });
});

test('wait_for_condition: another call during the wait is refused as busy; release_device or a client cancel ends the wait at once', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const waiting = w.client.callTool({ name: 'wait_for_condition', arguments: { session, element: 'Never shown', timeoutS: 30 } });
  await new Promise((r) => setTimeout(r, 300));
  await refused(w, 'observe_device', { session, includeScreenshot: false }, /busy with another call/);
  await refused(w, 'wait_for_condition', { session, gone: 'x' }, /busy/);
  const started = Date.now();
  const { out: released } = await call<{ alreadyEnded: string | null }>(w, 'release_device', { session });
  assert.equal(released.alreadyEnded, null);
  const ended = await waiting;
  assert.equal(ended.isError, true, text(ended));
  assert.match(text(ended), /ended|cancel|abort/i);
  assert.ok(Date.now() - started < 10_000, 'ended long before the timeout');
  assert.equal(w.releases.length, 1);

  const s2 = await acquire(w);
  const stop2 = new AbortController();
  const t0 = Date.now();
  const pending = w.client.callTool({ name: 'wait_for_condition', arguments: { session: s2, element: 'Never shown', timeoutS: 30 } }, { signal: stop2.signal });
  setTimeout(() => stop2.abort(new Error('client cancelled')), 300);
  await assert.rejects(pending);
  // The server's call ends too: the session is free again soon.
  for (let i = 0; i < 100; i++) {
    const r = await w.client.callTool({ name: 'observe_device', arguments: { session: s2, includeScreenshot: false } });
    if (!r.isError) break;
    assert.match(text(r), /busy|still running/);
    await new Promise((r) => setTimeout(r, 50));
  }
  const { out: obs } = await call<Observed>(w, 'observe_device', { session: s2, includeScreenshot: false });
  assert.match(obs.observation.elements, /Log in/);
  assert.ok(Date.now() - t0 < 10_000);
  await call(w, 'release_device', { session: s2 });
});

test('wait_for_condition: a wait longer than the idle timeout does not end the session (the idle timer is paused)', async (t) => {
  const w = await world(t, {}, { host: { idleMs: 300 } });
  const session = await acquire(w);
  const { out } = await call<Waited>(w, 'wait_for_condition', { session, element: 'Never shown', timeoutS: 1.5 });
  assert.equal(out.matched, false);
  assert.equal(w.releases.length, 0, 'not released during the wait');
  await call(w, 'observe_device', { session, includeScreenshot: false });
  await call(w, 'release_device', { session });
});

test('wait_for_condition request: a capture that stops ends the wait early with its problems', async (t) => {
  let proxyPort: number | undefined;
  const w = await world(t, {}, {
    driver: (app) =>
      Object.assign(app, {
        attachProxy: async (o: { port: number }) => {
          proxyPort = o.port;
        },
        detachProxy: async () => {
          proxyPort = undefined;
        },
      }),
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env, FAKE_MITM_MODE: 'sigint-300' } } } },
  });
  const { out: acquired } = await call<{ session: string }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  const started = Date.now();
  await refused(w, 'wait_for_condition', { session: acquired.session, request: '/never', timeoutS: 30 }, /network capture stopped (before|during) the wait.*mitmdump stopped on its own/);
  assert.ok(Date.now() - started < 15_000, `ended early: ${Date.now() - started} ms`);
  assert.equal(proxyPort, undefined, 'the device proxy was reset');
  await call(w, 'release_device', { session: acquired.session });
});

test('waitCondition and pollUntil: one condition; polls until a hit or the deadline; cancelled with the signal', async () => {
  assert.deepEqual(waitCondition({ log: 'x' }), { kind: 'log', text: 'x' });
  assert.throws(() => waitCondition({}), /none was given/);
  let checks = 0;
  const hit = await pollUntil(async () => (++checks === 3 ? { detail: 'yes' } : undefined), { timeoutMs: 5000, pollMs: 10, signal: new AbortController().signal });
  assert.equal(hit.hit?.detail, 'yes');
  const finals: boolean[] = [];
  const miss = await pollUntil(async (final) => void finals.push(final), { timeoutMs: 50, pollMs: 20, signal: new AbortController().signal });
  assert.equal(miss.hit, undefined);
  assert.equal(finals.at(-1), true);
  assert.equal(finals.filter(Boolean).length, 1, 'one final check, at the deadline');
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error('cancelled')), 30);
  await assert.rejects(pollUntil(async () => undefined, { timeoutMs: 10_000, pollMs: 10, signal: stop.signal }), /cancelled|aborted/);
});

test('pollUntil with confirm: a finding counts on two checks in a row, the second past the deadline if need be', async () => {
  const opts = { pollMs: 20, confirm: true, signal: new AbortController().signal };
  // Found on every other check only: never two in a row.
  let checks = 0;
  const flicker = await pollUntil(async () => (++checks % 2 ? { detail: 'yes' } : undefined), { ...opts, timeoutMs: 100 });
  assert.equal(flicker.hit, undefined);
  // First found by the check at the deadline: one more, a whole poll later.
  const finals: boolean[] = [];
  const late = await pollUntil(async (final) => (finals.push(final), final ? { detail: 'yes' } : undefined), { ...opts, timeoutMs: 30 });
  assert.equal(late.hit?.detail, 'yes');
  assert.deepEqual(finals.slice(-2), [true, true]);
  assert.ok(late.elapsedMs >= 45, `elapsed ${late.elapsedMs}`);
});
