// The report viewer in a real browser: headless Chromium (Playwright) against serveReport on an
// artifacts dir that `apollo-run run` wrote. The runs are the CLI's (main() from @apollo-run/cli, as
// stub-llm.test.mjs runs it) on fake devices (FakeApp) with scripted models (@apollo-run/agent/testing),
// so summary.json, events.jsonl, the screenshots and the recording are the runner's own output.
// Run with `npm run test:e2e-report` (after `npm run build`); `npm test` runs it too.
//
// Playwright is a devDependency; its Chromium comes from `npx playwright install chromium`. Without
// it every test is skipped and says why, and the video test also needs ffmpeg on PATH to make a
// recording. With APOLLO_E2E_REQUIRE_BROWSER set, as in CI, a missing piece fails instead.
// APOLLO_E2E_SHOTS=<dir> saves a screenshot of each page checked there (deviceScaleFactor 1), for
// debugging only.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply } from '@apollo-run/agent/testing';
import { main } from '@apollo-run/cli';
import { serveReport } from '@apollo-run/report-web';
import { offsetIn, seekTarget, videoStartAt } from '@apollo-run/report-web/dist/app/model.js';

// The AI SDK's notices about the fake models' image parts are noise here.
globalThis.AI_SDK_LOG_WARNINGS = false;

const run = promisify(execFile);
/** The value the `pin` test's remember step reads: the viewer never shows it. */
const REMEMBERED = '493817';
/** The env's secret, typed by the `pin` test: in no page and no response. */
const PASSWORD = 'hunter2-very-secret';
/** How long each device action of the recorded run takes, so its steps lie apart in the video. */
const ACTION_MS = 350;
/** Markup in a step's message (the model's reason): the page shows these characters and makes no element of them. */
const MARKUP = 'Count reads 1 <img src=x onerror="globalThis.__xss=1">';
const TIMEOUT = 30_000;
/** Set by CI: everything the browser tests need must be there. */
const REQUIRED = Boolean(process.env.APOLLO_E2E_REQUIRE_BROWSER);

// ---- Playwright, Chromium and ffmpeg: what this machine has ----

/** Chromium launched, or why the browser tests are skipped. */
async function launch() {
  let chromium;
  try {
    ({ chromium } = createRequire(import.meta.url)('playwright'));
  } catch (err) {
    return { skip: `playwright cannot be loaded (${err.message.split('\n')[0]}); install it to run the browser tests` };
  }
  try {
    return { browser: await chromium.launch() };
  } catch (err) {
    return { skip: `Chromium does not launch (${err.message.split('\n')[0]})` };
  }
}

/** Why there is no recording to test with, or undefined when ffmpeg can make one. */
async function noFfmpeg() {
  try {
    const { stdout } = await run('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 10_000 });
    return /libx264/.test(stdout) ? undefined : 'ffmpeg has no libx264 encoder';
  } catch {
    return 'ffmpeg is not on PATH';
  }
}

const { browser, skip } = await launch();
const ffmpegSkip = skip ? undefined : await noFfmpeg();
if (REQUIRED && (skip || ffmpegSkip)) {
  await browser?.close();
  throw new Error(`APOLLO_E2E_REQUIRE_BROWSER is set, but ${skip ?? ffmpegSkip}`);
}
after(() => browser?.close());

// ---- The app, the models and the runs ----

/** A counter (Next adds one), a password field and, with `code`, the pairing code on screen. */
function shopApp({ code = false } = {}) {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: (app) => [
          { key: 'count', className: 'android.widget.TextView', id: 'count', text: `Count: ${Number(app.data.count ?? 0)}`, bounds: { x: 0, y: 300, width: 1080, height: 120 } },
          ...(code ? [{ key: 'code', className: 'android.widget.TextView', id: 'code', text: REMEMBERED, bounds: { x: 0, y: 450, width: 1080, height: 100 } }] : []),
          {
            key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 1; },
          },
          { key: 'password', className: 'android.widget.EditText', id: 'password', hint: 'Password', field: 'password', secure: true, bounds: { x: 60, y: 900, width: 960, height: 140 } },
        ],
      },
    },
  };
}

const probe = new FakeApp(shopApp());
const NEXT = probe.find('next').index;
const PASSWORD_FIELD = probe.find('password').index;
const base = { plan: '[→ step]', think: 'The Next button is on the screen' };
const act = (action) => reply({ ...base, decision: { status: 'act', action } });
const tapNext = () => act({ type: 'tap', target: { description: 'the Next button', index: NEXT } });
const done = (reason = 'done') => reply({ ...base, decision: { status: 'done', reason } });
/** The planner's replies per test id. */
const SCRIPTS = {
  checkout: () => [tapNext(), done(MARKUP), tapNext(), done(), tapNext(), done()],
  pin: () => [act({ type: 'input_text', text: '${secrets.password}', target: { description: 'the password field', index: PASSWORD_FIELD } }), done()],
};

const FILES = {
  // app_file pins the build, so the second run replays from the cache.
  '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\napp_file:\n  android: ../../build/app.apk\nsecrets:\n  password: ${APP_PASSWORD}\n',
  'build/app.apk': 'apk build 1',
  '.apollo/tests/checkout.yaml': 'name: Checkout\nsteps:\n  - Tap Next\n  - Tap Next again\n  - Tap Next a third time\n',
  '.apollo/tests/pin.yaml':
    'name: Pin\nsteps:\n  - remember: { as: code, text_of: "id:code" }\n  - Type ${secrets.password} in the password field\n'
    + '  - assert: { text_equals: { target: "id:count", value: "Count: 9" } }\n',
};

/** A FakeApp whose actions take ACTION_MS and whose recordings are real H.264 mp4s (ffmpeg), as long as the recording ran. */
class RecordingApp extends FakeApp {
  async perform(action, signal) {
    await new Promise((resolve) => setTimeout(resolve, ACTION_MS));
    return super.perform(action, signal);
  }

  async startRecording(file) {
    this.recording = { file, at: Date.now() };
  }

  async stopRecording() {
    const { file, at } = this.recording;
    // A little shorter than the recorder ran: its first frame is then after the start request.
    const seconds = Math.max(0.5, (Date.now() - at - 200) / 1000).toFixed(2);
    await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=duration=${seconds}:size=320x240:rate=25`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '5', '-movflags', '+faststart', '-f', 'mp4', file,
    ], { timeout: 20_000 });
  }
}

/**
 * `apollo-run run <args>` in `root`, every device a fresh `App` (the shop app), the models scripted,
 * priced at $10 per million input tokens.
 */
async function apollo(root, args, { App = FakeApp, code = false, expect } = {}) {
  const out = [];
  const pool = { list: async () => [], acquire: async () => new App(shopApp({ code })), release: async () => {} };
  const exitCode = await main(['run', '--max-run-cost-usd', '1', ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, APP_PASSWORD: PASSWORD },
    home: '',
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => out.push(s) },
    signals: { on: () => {}, off: () => {} },
    exit: () => {},
    createPool: () => pool,
    llm: (_config, meter, t) => fakeLlm({ planner: SCRIPTS[t.id]() }, { meter, pricing: { [PLANNER_MODEL]: { input: 10, output: 0 } } }).llm,
    testOptions: { graceMs: 50, assertionTimeoutMs: 200 },
  });
  assert.equal(exitCode, expect, out.join(''));
}

/** The live run's checkout events, split after each step-end: what the run had written by then. */
let liveChunks = [];
let tmp;
let artifacts;
let report;

before(async () => {
  if (skip) return;
  tmp = await mkdtemp(path.join(tmpdir(), 'apollo-report-e2e-'));
  const root = path.join(tmp, 'proj');
  for (const [rel, text] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  artifacts = path.join(root, 'artifacts');
  const into = (name) => ['--artifacts', path.join(artifacts, name)];
  // record: checkout runs live and fills the replay cache; replay: it replays every step.
  await apollo(root, ['checkout.yaml', ...into('record')], { expect: 0 });
  await apollo(root, ['checkout.yaml', ...into('replay')], { expect: 0 });
  // pin: a remember step, a secret typed, then an assertion fails. It uses a secret, so it is not recorded.
  await apollo(root, ['pin.yaml', '--cache', 'off', '--record-video', ...into('pin')], { code: true, expect: 1 });
  // video: checkout recorded, its steps ACTION_MS apart.
  if (!ffmpegSkip) await apollo(root, ['checkout.yaml', '--cache', 'off', '--record-video', ...into('video')], { App: RecordingApp, expect: 0 });
  // live: a finished run taken back to its first step, its summary set aside: a run in progress.
  await apollo(root, ['checkout.yaml', '--cache', 'off', ...into('live')], { expect: 0 });
  const live = path.join(artifacts, 'live');
  const events = path.join(live, 'tests', 'checkout', 'events.jsonl');
  const lines = (await readFile(events, 'utf8')).split(/(?<=\n)/);
  liveChunks = [];
  let chunk = '';
  for (const line of lines) {
    chunk += line;
    if (JSON.parse(line).type === 'step-end') {
      liveChunks.push(chunk);
      chunk = '';
    }
  }
  liveChunks.push(chunk);
  assert.equal(liveChunks.length, 4, 'three steps, then the rest');
  await writeFile(events, liveChunks[0]);
  for (const f of ['summary.json', 'summary.md', 'junit.xml']) await rename(path.join(live, f), path.join(tmp, `live-${f}`));
  report = await serveReport({ dir: artifacts });
});

after(async () => {
  await report?.close();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

// ---- The page ----

/**
 * A page in a new context with the session (the report URL's token, exchanged for the cookie), and
 * what it saw: console errors and uncaught exceptions, requests with their Range header, and the
 * text of every response it fetched (an event stream excepted).
 */
async function open(t, hash = '') {
  const context = await browser.newContext({ deviceScaleFactor: 1 });
  context.setDefaultTimeout(10_000);
  t.after(() => context.close());
  const page = await context.newPage();
  const seen = { errors: [], ranges: [], responses: [], bodies: [] };
  page.on('console', (m) => {
    // A 404 is checked below, from the responses: which file was not there.
    if (/^Failed to load resource: the server responded with a status of 404/.test(m.text())) return;
    if (m.type() === 'error' || /Content Security Policy|Trusted Type/i.test(m.text())) seen.errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (err) => seen.errors.push(`pageerror: ${err.message}`));
  page.on('request', async (req) => {
    const headers = await req.allHeaders().catch(() => ({}));
    if (headers.range) seen.ranges.push({ url: req.url(), range: headers.range });
  });
  page.on('response', (res) => {
    const type = res.headers()['content-type'] ?? '';
    seen.responses.push({ url: res.url(), status: res.status(), type, contentRange: res.headers()['content-range'] });
    if (/json|ndjson|text\/(html|css|javascript|plain)/.test(type)) {
      seen.bodies.push(res.text().then((body) => ({ url: res.url(), body }), () => ({ url: res.url(), body: '' })));
    }
  });
  await page.goto(report.url);
  if (hash) await page.evaluate((h) => { globalThis.location.hash = h; }, hash);
  return { page, seen };
}

/** Save a screenshot of the page to APOLLO_E2E_SHOTS, when set (debugging only). */
async function shot(page, name) {
  const dir = process.env.APOLLO_E2E_SHOTS;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

/** Wait until `check()` holds, at most 5 s. */
async function until(what, check) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const bodyText = (page) => page.evaluate(() => globalThis.document.body.innerText);

/** The selected step's facts (`Decided by`, `Cost`, `Cache`, `Remembers`), label to value, as text. */
const facts = (page) =>
  page.locator('.step-button.is-selected .step-fact').evaluateAll((els) =>
    Object.fromEntries(els.map((el) => {
      const label = el.querySelector('.fact-label')?.textContent ?? '';
      return [label, el.textContent.slice(label.length).trim()];
    })));

function assertNoValues(text, where) {
  for (const value of [REMEMBERED, PASSWORD]) assert.ok(!text.includes(value), `${where} shows ${value}`);
}

/**
 * No CSP or Trusted Types violation, nor any other console error or uncaught exception. The only
 * 404 is the summary.json of the run in progress, which the page asks for first when it opens on it.
 */
function assertNoErrors(seen) {
  assert.deepEqual(seen.errors, []);
  const missing = seen.responses.filter((r) => r.status === 404).map((r) => new URL(r.url).pathname);
  assert.deepEqual(missing.filter((p) => p !== '/files/live/summary.json'), []);
}

const opts = { timeout: TIMEOUT, skip: skip ?? false };

test('report-web e2e: run list → run → test → timeline; a step shows its screenshot, verdict source, cost and cache hit', opts, async (t) => {
  const { page, seen } = await open(t);
  // The runs of the dir, the one in progress first.
  const runs = ffmpegSkip ? 4 : 5;
  await page.locator('.history-row').nth(runs - 1).waitFor();
  const rows = await page.locator('.history-row').allInnerTexts();
  assert.equal(rows.length, runs, rows.join('\n'));
  assert.match(rows[0], /Run in progress[\s\S]*live[\s\S]*1 started[\s\S]*Running/);
  await shot(page, 'runs');

  await page.locator('a.run-name-link[href="#/run/replay"]').click();
  await page.locator('.suite-row').first().waitFor();
  const run = await bodyText(page);
  assert.match(run, /Replay cache\s+3 replayed/i);
  assert.match(await page.locator('.suite-row').innerText(), /^checkout\n[\s\S]*Passed\tStep verdict\t\$0\.00\tall steps passed/);
  await shot(page, 'run');

  await page.locator('a.run-name-link[href="#/run/replay/test/checkout"]').click();
  await page.locator('.step-button').nth(2).waitFor();
  assert.deepEqual(await page.locator('.step-button .step-title').allInnerTexts(), ['Tap Next', 'Tap Next again', 'Tap Next a third time']);
  assert.deepEqual(await page.locator('.step-button .step-badges .cache-badge').allTextContents(), ['Replayed', 'Replayed', 'Replayed']);
  // A passing test opens on its last step.
  assert.equal(await page.locator('.step-button.is-selected').getAttribute('data-step-index'), '2');

  await page.locator('.step-button[data-step-index="0"]').click();
  const selected = page.locator('.step-button.is-selected[data-step-index="0"]');
  await selected.waitFor();
  assert.equal(await page.evaluate(() => globalThis.location.hash), '#/run/replay/test/checkout/step/0');
  assert.deepEqual(await facts(page), { 'Decided by': 'Replayed from cache', Cost: '$0.00 · 0 in / 0 out tokens', Cache: 'replayed 1 action from the cache' });
  // Its action, marked as replayed from the cache.
  assert.deepEqual(await selected.locator('.step-actions li').allTextContents(), ['cache tap (540, 670)']);
  const img = page.locator('.media-shell img.shot');
  const src = await img.getAttribute('src');
  assert.match(src, /^\/files\/replay\/tests\/checkout\/screenshot-\d{4}\.png$/);
  await until('the screenshot to be served', () => seen.responses.some((r) => r.url.endsWith(src) && r.status === 200 && r.type === 'image/png'));
  await shot(page, 'test-replayed');

  // The run that recorded the cache: the same step ran live, at a cost.
  await page.evaluate(() => { globalThis.location.hash = '#/run/record/test/checkout/step/0'; });
  const live = page.locator('.step-button.is-selected[data-step-index="0"] .step-expanded');
  await live.waitFor();
  await page.waitForFunction(() => globalThis.document.querySelector('.step-button.is-selected .cost-chip')?.textContent === '$0.0020', null, { timeout: 5_000 });
  const liveFacts = await facts(page);
  assert.equal(liveFacts['Decided by'], 'Step verdict');
  assert.match(liveFacts.Cost, /^\$0\.0020 · \d+ in \/ \d+ out tokens · 2 model calls/);
  assert.equal(liveFacts.Cache, 'ran live; miss: no cached entry for this step');
  // The step's message holds markup: shown as those characters, no element made of it, nothing run.
  assert.ok((await page.locator('.step-button.is-selected').textContent()).includes(MARKUP), 'the markup is shown as text');
  assert.equal(await page.locator('img[src="x"], [onerror]').count(), 0);
  assert.equal(await page.evaluate(() => globalThis.__xss), undefined);
  assertNoErrors(seen);
});

test('report-web e2e: a failed test opens on the step that failed, said to be decided by an assertion; remembered values and secrets appear in no page and no response', opts, async (t) => {
  const { page, seen } = await open(t, '#/run/pin');
  await page.locator('.suite-row').first().waitFor();
  assert.match(await page.locator('.suite-row').innerText(), /^pin\n[\s\S]*Failed\tAssertion\t\$0\.0020\tstep 3 /);
  const pages = [['run', await bodyText(page)]];

  await page.locator('a.run-name-link[href="#/run/pin/test/pin"]').click();
  await page.locator('.step-button').nth(2).waitFor();
  // The first step that did not pass is selected: the assertion.
  assert.equal(await page.locator('.step-button.is-selected').getAttribute('data-step-index'), '2');
  assert.equal(await page.locator('.step-button.is-selected .step-kind').textContent(), '3 · assert');
  assert.equal((await facts(page))['Decided by'], 'Assertion');
  assert.match(await page.locator('.attempt-summary').textContent(), /Decided by\s*Assertion/);
  await shot(page, 'test-failed');
  pages.push(['test', await bodyText(page)]);
  for (const index of [0, 1]) {
    await page.locator(`.step-button[data-step-index="${index}"]`).click();
    await page.locator(`.step-button.is-selected[data-step-index="${index}"] .step-expanded`).waitFor();
    pages.push([`step ${index}`, await bodyText(page)]);
    if (index === 0) assert.equal((await facts(page)).Remembers, '${memory.code}');
  }
  // The remember step: its key and status, never the value.
  const remember = await page.locator('.step-button[data-step-index="0"]').innerText();
  assert.match(remember, /remember code: text of id:code/);
  const [, step0] = pages.find(([name]) => name === 'step 0');
  assert.match(step0, /remembered code \(the value is not shown: it may be a secret\)/);
  // The secret step's screenshots were left out by the runner.
  assert.match(pages.at(-1)[1], /Type \$\{secrets\.password\} in the password field/);
  // Run with --record-video, the test was not recorded: it uses a secret.
  assert.equal(await page.locator('.media-note').first().textContent(), 'No recording: not recorded: the test uses secrets');
  assert.equal(await page.locator('video').count(), 0);
  await page.evaluate(() => { globalThis.location.hash = ''; });
  await page.locator('.history-row').first().waitFor();
  pages.push(['runs', await bodyText(page)]);

  for (const [name, text] of pages) assertNoValues(text, `the ${name} page`);
  const bodies = await Promise.all(seen.bodies);
  assert.ok(bodies.some((b) => b.url.endsWith('/files/pin/tests/pin/events.jsonl')), 'the events were fetched');
  assert.ok(bodies.some((b) => b.url.endsWith('/files/pin/summary.json')), 'the summary was fetched');
  for (const { url, body } of bodies) assertNoValues(body, url);
  assertNoErrors(seen);
});

test('report-web e2e: the session token is required: no cookie, no token or a wrong one gets 401 and nothing of the dir', opts, async (t) => {
  const context = await browser.newContext({ deviceScaleFactor: 1 });
  context.setDefaultTimeout(10_000);
  t.after(() => context.close());
  const origin = new URL(report.url).origin;
  for (const url of ['/', '/api/runs', '/files/pin/summary.json', '/files/pin/tests/pin/events.jsonl', '/app/main.js', `/?token=${'x'.repeat(43)}`]) {
    const res = await context.request.get(`${origin}${url}`, { maxRedirects: 0 });
    assert.equal(res.status(), 401, url);
    assert.doesNotMatch(await res.text(), /checkout|pin|suiteName/, url);
  }
  // A page without the token shows no report.
  const page = await context.newPage();
  const res = await page.goto(`${origin}/`);
  assert.equal(res.status(), 401);
  assert.doesNotMatch(await bodyText(page), /Test runs|Checkout/);
  // With it, the same context gets the cookie and the report.
  const ok = await page.goto(report.url);
  assert.equal(ok.status(), 200);
  assert.ok((await context.cookies()).some((c) => c.httpOnly && c.sameSite === 'Strict'), 'an HttpOnly, SameSite=Strict session cookie');
  assert.equal((await context.request.get(`${origin}/api/runs`)).status(), 200);
});

test('report-web e2e: the video seeks to the selected or clicked step, the screenshot covers it until seeked, byte ranges are served, and the step played is marked', { ...opts, skip: skip ?? ffmpegSkip ?? false }, async (t) => {
  const context = await browser.newContext({ deviceScaleFactor: 1 });
  context.setDefaultTimeout(10_000);
  t.after(() => context.close());
  // When each seek of the video ended, and when the overlay was hidden (page time, ms).
  await context.addInitScript(() => {
    const log = (globalThis.__videoLog = []);
    globalThis.document.addEventListener('seeked', (e) => log.push({ event: 'seeked', at: globalThis.performance.now(), time: e.target.currentTime }), true);
    new globalThis.MutationObserver((records) => {
      for (const r of records) if (r.target.classList?.contains('video-overlay') && r.target.hidden) log.push({ event: 'overlay-hidden', at: globalThis.performance.now() });
    }).observe(globalThis.document, { attributes: true, attributeFilter: ['hidden'], subtree: true });
  });
  const page = await context.newPage();
  const seen = { errors: [], ranges: [], responses: [] };
  page.on('console', (m) => { if (m.type() === 'error') seen.errors.push(m.text()); });
  page.on('pageerror', (err) => seen.errors.push(err.message));
  page.on('request', async (req) => {
    const headers = await req.allHeaders().catch(() => ({}));
    if (headers.range) seen.ranges.push({ url: req.url(), range: headers.range });
  });
  page.on('response', (res) => seen.responses.push({ url: res.url(), status: res.status(), contentRange: res.headers()['content-range'] }));
  await page.goto(report.url);
  const playable = await page.evaluate(() => globalThis.document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E"'));
  if (playable === '') {
    assert.ok(!REQUIRED, 'this Chromium cannot play H.264 in MP4');
    t.skip('this Chromium cannot play H.264 in MP4');
    return;
  }
  await page.evaluate(() => { globalThis.location.hash = '#/run/video/test/checkout/step/2'; });
  const video = page.locator('video.step-video');
  await video.waitFor();
  assert.match(await video.getAttribute('src'), /^\/files\/video\/tests\/checkout\/video\.mp4$/);
  const overlay = page.locator('.video-overlay');
  assert.match(await overlay.getAttribute('src') ?? '', /^\/files\/video\/tests\/checkout\/screenshot-\d{4}\.png$/, "the step's screenshot covers the video");
  await page.waitForFunction(() => globalThis.document.querySelector('.video-overlay')?.hidden === true, null, { timeout: 10_000 });
  await shot(page, 'video');

  // Where the step is: the video's start from its stop request less its duration, as the runner timed it.
  const state = await video.evaluate((v) => ({
    currentTime: v.currentTime,
    duration: v.duration,
    startRequestedAt: Number(v.dataset.startRequestedAt),
    startedAt: Number(v.dataset.startedAt),
    stopRequestedAt: Number(v.dataset.stopRequestedAt),
    stepAt: Number(v.dataset.stepAt),
  }));
  const timing = { startRequestedAt: state.startRequestedAt, startedAt: state.startedAt, stopRequestedAt: state.stopRequestedAt };
  assert.notEqual(videoStartAt(timing, state.duration), timing.startedAt, 'placed from the stop request less the duration');
  const target = seekTarget(offsetIn(timing, state.stepAt, state.duration), state.duration);
  assert.ok(target > ACTION_MS / 1000, `step 3 is ${target} s in: past step 1's ${ACTION_MS} ms action`);
  assert.ok(Math.abs(state.currentTime - target) < 0.05, `the video is at ${state.currentTime} s, step 3 at ${target} s`);

  const log = await page.evaluate(() => globalThis.__videoLog);
  const seeked = log.find((e) => e.event === 'seeked');
  const hidden = log.find((e) => e.event === 'overlay-hidden');
  assert.ok(seeked && Math.abs(seeked.time - target) < 0.05, JSON.stringify(log));
  assert.ok(hidden && hidden.at >= seeked.at, `the overlay was hidden after the seek ended: ${JSON.stringify(log)}`);

  // Seeking is served from byte ranges.
  const mp4 = seen.responses.filter((r) => r.url.endsWith('/video.mp4'));
  assert.ok(seen.ranges.some((r) => r.url.endsWith('/video.mp4') && /^bytes=\d+-\d*$/.test(r.range)), JSON.stringify(seen.ranges));
  assert.ok(mp4.some((r) => r.status === 206 && /^bytes \d+-\d+\/\d+$/.test(r.contentRange ?? '')), JSON.stringify(mp4));

  // A click on step 2 seeks to just after its start.
  const startOf = async (index) => offsetIn(timing, Number(await page.locator(`.step-button[data-step-index="${index}"]`).getAttribute('data-step-at')), state.duration);
  const target2 = seekTarget(await startOf(1), state.duration);
  await page.locator('.step-button[data-step-index="1"] .step-title').click();
  await page.locator('.step-button.is-selected[data-step-index="1"]').waitFor();
  await page.waitForFunction((time) => globalThis.__videoLog.some((e) => e.event === 'seeked' && Math.abs(e.time - time) < 0.05), target2, { timeout: 5_000 });
  assert.ok(target2 < target, `step 2 (${target2} s) is before step 3 (${target} s)`);
  await page.waitForFunction(() => globalThis.document.querySelector('.video-overlay')?.hidden === true, null, { timeout: 5_000 });

  // Played from just before step 3, the video marks step 3 as the one played once it gets there.
  const start3 = await startOf(2);
  await video.evaluate((v, time) => { v.muted = true; v.currentTime = time; return v.play(); }, Math.max(0, start3 - 0.15));
  await page.locator('.step-button.is-playing[data-step-index="2"]').waitFor({ timeout: 5_000 });
  assert.ok(await video.evaluate((v) => v.currentTime) >= start3, 'marked once the video is past its start');
  assert.equal(await page.locator('.step-button.is-playing').count(), 1);
  await video.evaluate((v) => v.pause());
  assert.deepEqual(seen.errors, []);
});

test('report-web e2e: a run in progress: a step written to events.jsonl shows within 2 s without a reload, and the finished run once summary.json is there', opts, async (t) => {
  const { page, seen } = await open(t, '#/run/live/test/checkout');
  await page.locator('.step-button').first().waitFor();
  assert.equal(await page.locator('.step-button').count(), 1);
  await page.locator('.live-indicator[data-state="open"]').waitFor({ timeout: 5_000 });
  assert.match(await page.locator('.report-header').textContent(), /Run in progress[\s\S]*Running/);
  // A marker the page keeps until it is reloaded.
  await page.evaluate(() => { globalThis.__notReloaded = true; });
  await shot(page, 'live-1');

  const events = path.join(artifacts, 'live', 'tests', 'checkout', 'events.jsonl');
  const written = Date.now();
  await appendFile(events, liveChunks[1]);
  await page.locator('.step-button').nth(1).waitFor({ timeout: 5_000 });
  const ms = Date.now() - written;
  assert.ok(ms < 2_000, `the step showed after ${ms} ms`);
  assert.deepEqual(await page.locator('.step-button .step-title').allInnerTexts(), ['Tap Next', 'Tap Next again']);
  assert.equal(await page.evaluate(() => globalThis.__notReloaded), true, 'not reloaded');
  await shot(page, 'live-2');

  // The run ends: the rest of the events, then summary.json.
  await appendFile(events, liveChunks[2] + liveChunks[3]);
  for (const f of ['junit.xml', 'summary.md', 'summary.json']) await rename(path.join(tmp, `live-${f}`), path.join(artifacts, 'live', f));
  await page.locator('.report-header .status-pill', { hasText: 'Passed' }).waitFor({ timeout: 5_000 });
  assert.equal(await page.locator('.live-indicator').count(), 0, 'no longer followed');
  assert.equal(await page.locator('.step-button').count(), 3);
  assert.equal(await page.evaluate(() => globalThis.__notReloaded), true, 'not reloaded');
  await shot(page, 'live-done');
  assertNoErrors(seen);
});
