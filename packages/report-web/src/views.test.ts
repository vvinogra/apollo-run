import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSummaryJson } from '@apollo-run/runner';
import { SecretVault } from '@apollo-run/spec';
import { buildTimeline, formatUsd, liveAttempts, liveSummaryTest, parseJsonl, parseSummary, testAttempts, toRunListEntry, type RunListEntry, type RunProgress } from './app/model.js';
import { renderLiveRun, renderMessage, renderRun, renderRunList, renderTest, type Doc } from './app/views.js';
import { HOSTILE, LOGIN_EVENTS, PAIRING_EVENTS, PAIRING_RUN, REMEMBERED, RUN, SIGNUP_ATTEMPT_2_EVENTS } from './test-helpers.js';

/** The part of the DOM the views use: elements with attributes and children, and text nodes. */
class FakeNode {
  readonly attrs = new Map<string, string>();
  readonly children: FakeNode[] = [];
  constructor(readonly tag: string, readonly text?: string) {}
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
  }
  append(...nodes: (FakeNode | string)[]): void {
    for (const n of nodes) {
      // The views turn every string into a text node themselves.
      assert.ok(n instanceof FakeNode, 'append() got a raw string');
      this.children.push(n);
    }
  }
  *walk(): Generator<FakeNode> {
    yield this;
    for (const c of this.children) yield* c.walk();
  }
  get textContent(): string {
    return this.text ?? this.children.map((c) => c.textContent).join('');
  }
}

const doc = {
  createElement: (tag: string) => new FakeNode(tag.toLowerCase()),
  createTextNode: (text: string) => new FakeNode('#text', text),
} as unknown as Doc;

const nodes = (el: unknown): FakeNode[] => [...(el as FakeNode).walk()];
const elements = (el: unknown, tag: string): FakeNode[] => nodes(el).filter((n) => n.tag === tag);
const attemptTabs = (el: unknown): FakeNode[] => nodes(el).filter((n) => /^attempt-tab( |$)/.test(n.attrs.get('class') ?? ''));

/** Hostile text only ever lands in text nodes; no element or event handler comes from data. */
function assertInert(el: unknown, { shown = true } = {}): void {
  const all = nodes(el);
  if (shown) assert.ok(all.some((n) => n.tag === '#text' && n.text!.includes(HOSTILE)), 'the hostile text is shown');
  assert.equal(all.filter((n) => n.tag === 'script').length, 0);
  for (const n of all) {
    for (const [k, v] of n.attrs) {
      assert.ok(!/^on/i.test(k), `event handler attribute ${k}`);
      assert.ok(!v.includes('<'), `markup in attribute ${k}=${v}`);
    }
  }
  for (const img of elements(el, 'img')) assert.match(img.attrs.get('src')!, /^\/files\//);
  // Routes, and the capture's HAR download (a served artifact).
  for (const a of elements(el, 'a')) assert.match(a.attrs.get('href')!, a.attrs.has('download') ? /^\/files\/[^?#]*\.har$/ : /^#\//);
}

const summary = parseSummary(runSummaryJson(RUN))!;

test('run list links each run', () => {
  const runs: RunListEntry[] = [{ id: '.', suiteName: HOSTILE, startedAt: '2026-12-13T10:00:00Z', durationMs: 1000, totals: summary.totals, costUsd: null, budget: null }];
  const el = renderRunList(doc, runs);
  assertInert(el);
  assert.deepEqual(elements(el, 'a').map((a) => a.attrs.get('href')), ['#/run/.']);
  assert.match((el as unknown as FakeNode).textContent, /1 \/ 3/);
  assert.match((elements(renderRunList(doc, []), 'div').at(-1)!).textContent, /No summary\.json/);
});

test('run view lists tests with status and links to them', () => {
  const el = renderRun(doc, 'nightly', summary);
  assertInert(el);
  const hrefs = elements(el, 'a').map((a) => a.attrs.get('href'));
  assert.deepEqual(hrefs, ['#/', '#/run/nightly/test/login', '#/run/nightly/test/auth%2Fsignup%5B0%5D', '#/run/nightly/test/logout']);
  const pills = nodes(el).filter((n) => n.attrs.get('class')?.startsWith('status-pill')).map((n) => n.attrs.get('class'));
  assert.deepEqual(pills, ['status-pill failure', 'status-pill failure', 'status-pill flaky', 'status-pill not_executed']);
});

test('test view: step timeline, selected step and its screenshots', () => {
  const el = renderTest(doc, {
    runId: '.',
    suiteName: 'smoke',
    test: summary.tests[0]!,
    events: { timeline: buildTimeline(LOGIN_EVENTS), dir: 'tests/login', badLines: 1 },
    step: 0,
  });
  assertInert(el);
  const steps = nodes(el).filter((n) => n.attrs.get('class')?.startsWith('step-button'));
  assert.deepEqual(steps.map((s) => [s.attrs.get('href'), s.attrs.get('class')]), [
    ['#/run/./test/login/step/0', 'step-button is-selected'],
    ['#/run/./test/login/step/1', 'step-button'],
  ]);
  // The last screenshot of the step is shown, with a thumbnail strip linking each one.
  const imgs = elements(el, 'img').map((i) => i.attrs.get('src'));
  assert.deepEqual(imgs, ['/files/tests/login/screenshot-0002.png', '/files/tests/login/screenshot-0001.png', '/files/tests/login/screenshot-0002.png']);
  assert.ok(elements(el, 'a').some((a) => a.attrs.get('href') === '#/run/./test/login/step/0/shot/0'));
  assert.match((el as unknown as FakeNode).textContent, /1 line\(s\) of events\.jsonl could not be read/);
});

test('test view opens the failing step by default; an omitted screenshot is not shown', () => {
  const el = renderTest(doc, {
    runId: 'nightly',
    suiteName: 'smoke',
    test: summary.tests[0]!,
    events: { timeline: buildTimeline(LOGIN_EVENTS), dir: 'tests/login', badLines: 0 },
  });
  assertInert(el);
  const selected = nodes(el).find((n) => n.attrs.get('class') === 'step-button is-selected')!;
  assert.equal(selected.attrs.get('href'), '#/run/nightly/test/login/step/1');
  assert.match(selected.textContent, /failed tap: no element/);
  assert.equal(elements(el, 'img').length, 0);
  assert.match((el as unknown as FakeNode).textContent, /a secret or remembered value may be on screen/);
});

test('test view without events', () => {
  const el = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[2]! });
  assert.match((el as unknown as FakeNode).textContent, /No events were recorded/);
  assert.equal(elements(el, 'img').length, 0);
});

test('test view: events that could not be loaded leave the test view with a notice', () => {
  const flaky = summary.tests[1]!;
  const el = renderTest(doc, { runId: '.', suiteName: 'smoke', test: flaky, attempts: testAttempts(flaky), attempt: 2, reportedAttempt: 2, eventsError: `/files/x/events.jsonl: 500 ${HOSTILE}` });
  assertInert(el);
  const text = (el as unknown as FakeNode).textContent;
  assert.match(text, /The events of this test could not be loaded: \/files\/x\/events\.jsonl: 500/);
  assert.doesNotMatch(text, /No events were recorded/);
  // The rest of the test view is still there: header, result and attempt tabs.
  assert.match(text, /auth\/signup/);
  assert.match(text, /Attempt 1: first attempt failed/);
  assert.equal(attemptTabs(el).length, 2);
});

test('test view of a retried test: one tab per attempt, links stay on the shown attempt', () => {
  const flaky = summary.tests[1]!;
  const attempts = testAttempts(flaky);
  const timeline = buildTimeline(LOGIN_EVENTS);
  const el = renderTest(doc, { runId: '.', suiteName: 'smoke', test: flaky, attempts, attempt: 1, reportedAttempt: 2, events: { timeline, dir: 'tests/auth/signup[0]', badLines: 0 }, step: 0 });
  // Routes, and the capture's HAR download (a served artifact).
  for (const a of elements(el, 'a')) assert.match(a.attrs.get('href')!, a.attrs.has('download') ? /^\/files\/[^?#]*\.har$/ : /^#\//);
  const tabs = attemptTabs(el);
  assert.deepEqual(tabs.map((t) => [t.attrs.get('href'), t.attrs.get('class'), t.attrs.get('aria-current'), t.textContent]), [
    ['#/run/./test/auth%2Fsignup%5B0%5D/attempt/1', 'attempt-tab is-selected', 'page', 'Attempt 1'],
    ['#/run/./test/auth%2Fsignup%5B0%5D/attempt/2', 'attempt-tab', undefined, 'Attempt 2 (reported)'],
  ]);
  const steps = nodes(el).filter((n) => n.attrs.get('class')?.startsWith('step-button')).map((s) => s.attrs.get('href'));
  assert.deepEqual(steps, ['#/run/./test/auth%2Fsignup%5B0%5D/attempt/1/step/0', '#/run/./test/auth%2Fsignup%5B0%5D/attempt/1/step/1']);
  assert.ok(elements(el, 'a').some((a) => a.attrs.get('href') === '#/run/./test/auth%2Fsignup%5B0%5D/attempt/1/step/0/shot/0'));
  assert.deepEqual(elements(el, 'img').map((i) => i.attrs.get('src'))[0], '/files/tests/auth/signup%5B0%5D/screenshot-0002.png');
  // A test that ran once has no tabs and no attempt in its links.
  const once = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, attempts: testAttempts(summary.tests[0]!), attempt: 1, reportedAttempt: 1, events: { timeline, dir: 'tests/login', badLines: 0 } });
  assert.equal(attemptTabs(once).length, 0);
  assert.ok(nodes(once).filter((n) => n.attrs.get('class')?.startsWith('step-button')).every((n) => !n.attrs.get('href')!.includes('/attempt/')));
});

// ---- Verdict source, cost and cache (appolo-gqi.2) ----

const byClass = (el: unknown, cls: string): FakeNode[] => nodes(el).filter((n) => (n.attrs.get('class') ?? '').split(' ').includes(cls));
/** The value of each meta card, by label. */
const cards = (el: unknown): Record<string, string> =>
  Object.fromEntries(byClass(el, 'detail-meta-card').map((c) => [c.children[0]!.textContent, c.children[1]!.textContent]));

test('run list: cost against the run budget', () => {
  const el = renderRunList(doc, [toRunListEntry('.', summary), { ...toRunListEntry('old', summary), costUsd: null, budget: null }]);
  assert.deepEqual(elements(el, 'th').map((th) => th.textContent), ['Suite', 'Started', 'Duration', 'Passed', 'Cost', 'Status']);
  assert.deepEqual(byClass(el, 'cost-cell').map((c) => c.textContent), ['$0.07 / $0.10 (68%)', 'NA']);
  const over = renderRunList(doc, [{ ...toRunListEntry('.', summary), budget: { costUsd: 0.2, limitUsd: 0.1, exceeded: true, actionsUsed: 3 } }]);
  assert.deepEqual(byClass(over, 'over-budget').map((c) => c.textContent), ['$0.20 / $0.10 (200%)']);
});

test('run view: verdict source and cost per test, run cost against budget and cache totals', () => {
  const el = renderRun(doc, '.', summary);
  assertInert(el);
  assert.deepEqual(elements(el, 'th').map((th) => th.textContent), ['Test', 'Duration', 'Status', 'Decided by', 'Cost', 'Message']);
  assert.deepEqual(byClass(el, 'verdict-cell').map((c) => c.textContent), ['Step verdict', 'Step verdict', 'Budget stop (not started: run cancelled)']);
  assert.deepEqual(byClass(el, 'cost-cell').map((c) => c.textContent), ['$0.03', '$0.03 (1 other attempt $0.02)', 'NA']);
  const c = cards(el);
  assert.equal(c['Cost / budget'], '$0.07 / $0.10 (68%)');
  assert.equal(c['Replay cache'], '1 replayed · 3 live · 1 healed');
  assert.equal(byClass(el, 'over-budget').length, 0);
});

test('a test skipped for the platform: listed with its reason, decided by the platform filter; counted apart in the run and the run list', () => {
  const reason = `test runs on ios only; the device is android ${HOSTILE}`;
  const s = parseSummary(runSummaryJson({ ...RUN, skipped: [{ testId: 'face-id', reason, file: 'face-id.yaml' }] }))!;
  const el = renderRun(doc, '.', s);
  assertInert(el);
  assert.deepEqual(elements(el, 'a').map((a) => a.attrs.get('href')).at(-1), '#/run/./test/face-id');
  const row = elements(el, 'tr').at(-1)!;
  assert.deepEqual(row.children.map((c) => c.textContent), ['face-ide2e/tests/face-id.yaml', 'NA', 'Not executed', 'Platform filter', 'NA', reason]);
  const c = cards(el);
  assert.equal(c['Not executed'], '2');
  assert.equal(c['Skipped for the platform'], '1');
  assert.equal(cards(renderRun(doc, '.', summary))['Skipped for the platform'], undefined, 'no card without such a test');

  const list = renderRunList(doc, [toRunListEntry('.', s)]);
  assert.match((list as unknown as FakeNode).textContent, /1 \/ 3 · 1 skipped for the platform/);
  // A run whose tests passed but for one skipped for the platform passed.
  const passed = parseSummary(runSummaryJson({ ...RUN, tests: RUN.tests.slice(1), notStarted: [], skipped: [{ testId: 'face-id', reason, file: 'face-id.yaml' }] }))!;
  assert.deepEqual(byClass(renderRunList(doc, [toRunListEntry('.', passed)]), 'status-pill').map((p) => p.textContent), ['Passed']);

  const t = renderTest(doc, { runId: '.', suiteName: 'smoke', test: s.tests.at(-1)! });
  assertInert(t);
  assert.equal(cards(t)['Decided by'], 'Platform filter');
  assert.ok(byClass(t, 'analysis-copy').some((p) => p.textContent === reason), 'the reason is the message');
});

test('run view: a limit the file holds but not as a dollar amount shows as NA, not as no limit', () => {
  const raw = JSON.parse(JSON.stringify(runSummaryJson(RUN))) as Record<string, unknown> & { budget: Record<string, unknown> };
  raw.budget.limitUsd = 'unlimited';
  const s = parseSummary(raw)!;
  const c = cards(renderRun(doc, '.', s));
  assert.equal(c['Cost / budget'], `${formatUsd(s.budget!.costUsd)} / NA`);
  assert.equal(c.Cost, undefined);
  raw.budget.limitUsd = null;
  const none = cards(renderRun(doc, '.', parseSummary(raw)!));
  assert.equal(none.Cost, `${formatUsd(s.budget!.costUsd)} (no limit)`);
});

test('run view of an older summary: no cost or cache cards it cannot fill', () => {
  const old = JSON.parse(JSON.stringify(runSummaryJson(RUN))) as Record<string, unknown> & { tests: Record<string, unknown>[] };
  delete old.budget;
  delete old.cache;
  delete old.costUsd;
  for (const t of old.tests) for (const k of ['costUsd', 'retriedCostUsd', 'attempts', 'cache']) delete t[k];
  const s = parseSummary(old)!;
  const el = renderRun(doc, '.', s);
  assertInert(el);
  const c = cards(el);
  assert.equal(c.Cost, 'NA');
  assert.equal(c['Replay cache'], undefined);
  assert.deepEqual(byClass(el, 'cost-cell').map((x) => x.textContent), ['NA', 'NA', 'NA']);
  const t = renderTest(doc, { runId: '.', suiteName: 'smoke', test: s.tests[1]! });
  assert.equal(cards(t).Cost, 'NA');
  assert.equal(cards(t)['Replay cache'], undefined);
});

test('test view: verdict, cost over every attempt, cache; the shown attempt and its steps', () => {
  const flaky = summary.tests[1]!;
  const attempts = testAttempts(flaky);
  const timeline = buildTimeline(SIGNUP_ATTEMPT_2_EVENTS);
  const at = (step: number) => renderTest(doc, { runId: '.', suiteName: 'smoke', test: flaky, attempts, attempt: 2, reportedAttempt: 2, events: { timeline, dir: 'attempts/2/auth/signup[0]', badLines: 0 }, step });
  const el = at(1);
  assertInert(el);
  const c = cards(el);
  assert.equal(c['Decided by'], 'Step verdict');
  assert.equal(c.Cost, '$0.03 (1 other attempt $0.02)');
  assert.equal(c['Replay cache'], '1 replayed · 1 live · 1 healed');
  // The attempt's own result line: its verdict, spend with teardown and roles apart, its cache use.
  const summaryEl = byClass(el, 'attempt-summary')[0]!;
  assert.deepEqual(byClass(summaryEl, 'attempt-fact').map((f) => f.textContent), [
    'Decided by Step verdict',
    'Cost $0.01 + teardown $0.0020',
    'By role planner $0.0080 · verifier $0.0040',
    'Cache 1 replayed · 1 live · 1 heal queued',
  ]);
  assert.match(summaryEl.textContent, /^Attempt 2Passed/);
  // Each step row: its cache badge and cost.
  const rows = byClass(el, 'step-button');
  assert.deepEqual(rows.map((r) => byClass(r, 'step-badges')[0]?.children.map((b) => [b.attrs.get('class'), b.textContent])), [
    [['cache-badge replayed', 'Replayed'], ['cost-chip', '$0.00']],
    [['cache-badge healed', 'Healed'], ['cost-chip', '$0.01']],
    [['cost-chip', '$0.00']],
  ]);
  // The selected step: what decided it, the verifier's verdict, its cost and cache use.
  const facts = byClass(el, 'step-fact').map((f) => f.textContent);
  assert.deepEqual(facts, [
    'Decided by Verifier',
    'Verifier pass: terms accepted',
    'Cost $0.01 · 1200 in / 85 out tokens · 3 model calls (planner-1, verifier-1)',
    `Cache ran live; miss: selector text=Accept not on screen ${HOSTILE}; new entry of 1 action queued to replace the cached one`,
  ]);
  // A replayed step: its actions are marked as coming from the cache.
  const replayed = at(0);
  assertInert(replayed, { shown: false });
  assert.ok(byClass(replayed, 'step-fact').some((f) => f.textContent === 'Decided by Replayed from cache'));
  const actions = elements(byClass(replayed, 'step-actions')[0], 'li');
  assert.deepEqual(actions.map((li) => [byClass(li, 'cache-badge').length, li.textContent]), [[1, 'cache tap (10, 20)']]);
  // An assert step.
  assert.ok(byClass(at(2), 'step-fact').some((f) => f.textContent === 'Decided by Assertion'));
});

test('test view of a test that ran once: "This run" summary from its result line', () => {
  const el = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, attempts: testAttempts(summary.tests[0]!), attempt: 1, reportedAttempt: 1, events: { timeline: buildTimeline(LOGIN_EVENTS), dir: 'tests/login', badLines: 0 } });
  assertInert(el);
  const s = byClass(el, 'attempt-summary')[0]!;
  assert.match(s.textContent, /^This runFailed/);
  assert.deepEqual(byClass(s, 'attempt-fact').map((f) => f.textContent), [
    'Decided by Step verdict',
    'Cost $0.03 + teardown $0.0040',
    'By role planner $0.03 · grounder $0.0050',
    'Cache 0 replayed · 2 live · 0 heal queued',
  ]);
  assert.equal(cards(el).Cost, '$0.03');
  // No result line yet (a test still running): no summary.
  const running = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, events: { timeline: buildTimeline(LOGIN_EVENTS.slice(0, 3)), dir: 'tests/login', badLines: 0 } });
  assert.equal(byClass(running, 'attempt-summary').length, 0);
});

// ---- Multi-device tests and shared memory ----

/** No text node or attribute of the tree holds `value`. */
function assertNowhere(el: unknown, value: string): void {
  for (const n of nodes(el)) {
    assert.ok(!(n.text ?? '').includes(value), `text node ${JSON.stringify(n.text)}`);
    for (const [k, v] of n.attrs) assert.ok(!v.includes(value), `attribute ${k}=${v}`);
  }
}

test('test view of a multi-device test: each step\'s role; remember steps by key, never their value', () => {
  const pairing = parseSummary(runSummaryJson(PAIRING_RUN))!.tests[0]!;
  const timeline = buildTimeline(PAIRING_EVENTS);
  const at = (step?: number) => renderTest(doc, {
    runId: '.', suiteName: 'pairing', test: pairing, attempts: testAttempts(pairing), attempt: 1, reportedAttempt: 1,
    events: { timeline, dir: 'tests/pairing', badLines: 0 }, ...(step !== undefined ? { step } : {}),
  });
  const el = at();
  assertInert(el, { shown: false });
  const rows = byClass(el, 'step-button');
  assert.deepEqual(rows.map((r) => byClass(r, 'step-kind')[0]!.textContent), [
    '1 · remember · alice', '2 · action · bob', '3 · remember · bob', '4 · assert · alice', '5 · remember · bob',
  ]);
  assert.deepEqual(rows.map((r) => byClass(r, 'device-chip').map((c) => c.textContent)), [['alice'], ['bob'], ['bob'], ['alice'], ['bob']]);
  assert.deepEqual(rows.map((r) => byClass(r, 'step-title')[0]!.textContent), [
    'remember code: text of id:pair_code', 'Open the pairing screen', 'remember echo: text of id:row-${memory.code}', '{"visible":"Paired"}', 'remember again: text of id:code',
  ]);
  // It opens on the remember step that failed: its key and a fixed reason, not the matches' text.
  const selected = rows.find((r) => r.attrs.get('class') === 'step-button is-selected')!;
  assert.equal(selected.attrs.get('href'), '#/run/./test/pairing/step/4');
  assert.equal(byClass(selected, 'step-message')[0]!.textContent, 'could not remember again: 2 elements matched, not one');
  assert.deepEqual(byClass(selected, 'step-fact').map((f) => f.textContent), ['Remembers ${memory.again}', 'Decided by Step verdict', 'Cost $0.00 · 0 in / 0 out tokens']);
  // The test's own message quotes that step the same way.
  assert.equal(byClass(el, 'analysis-card')[0]!.textContent, 'step 5 (remember again: text of id:code): could not remember again: 2 elements matched, not one');
  // A passed remember step whose runner message quotes the value in its filled selector.
  const echo = rows.find((r) => r.attrs.get('href') === '#/run/./test/pairing/step/2')!;
  assert.equal(byClass(at(2), 'step-message')[0]!.textContent, 'remembered echo (the value is not shown: it may be a secret)');
  assert.equal(byClass(echo, 'step-message').length, 0, 'only the selected step is expanded');
  // Whichever step is open, the value is nowhere: not in a text node, not in an attribute.
  for (const step of [undefined, 0, 1, 2, 3, 4]) assertNowhere(at(step), REMEMBERED);
  // The run view's message cell too.
  const run = renderRun(doc, '.', parseSummary(runSummaryJson(PAIRING_RUN))!);
  assertInert(run, { shown: false });
  assertNowhere(run, REMEMBERED);
  assert.equal(byClass(run, 'message-cell')[0]!.textContent, 'step 5 (remember again: text of id:code): could not remember again: 2 elements matched, not one');
});

test('test view of a one-device test: no device role', () => {
  const el = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, events: { timeline: buildTimeline(LOGIN_EVENTS), dir: 'tests/login', badLines: 0 } });
  assert.equal(byClass(el, 'device-chip').length, 0);
  assert.deepEqual(byClass(el, 'step-kind').map((k) => k.textContent), ['1 · action', '2 · action']);
});

test('a remember step quoted with a secret scrubbed out of its key: the run and test views show only fixed text after it', () => {
  const v = REMEMBERED;
  // runTest's message for the step, scrubbed by the env vault (secret `admin` inside the key `admin_pin`).
  const message = new SecretVault({ USER: 'admin' }).scrub(
    `step 2 (remember admin_pin: text of id:row-\${memory.code}): remember admin_pin: "id:row-${v}" is not visible after 5000 ms (9 attempts)`,
  );
  const raw = JSON.parse(JSON.stringify(runSummaryJson(PAIRING_RUN))) as { tests: Record<string, unknown>[] };
  raw.tests[0] = { ...raw.tests[0], message, flakyFailures: [message] };
  const s = parseSummary(raw)!;
  const shown = 'step 2 (remember ${secrets.USER}_pin: text of id:row-${memory.code}): could not remember a value (the reason is not shown: it can hold screen text)';
  const run = renderRun(doc, '.', s);
  assertNowhere(run, v);
  assert.equal(byClass(run, 'message-cell')[0]!.textContent, shown);
  const el = renderTest(doc, { runId: '.', suiteName: 'pairing', test: s.tests[0]! });
  assertNowhere(el, v);
  assert.deepEqual(byClass(el, 'analysis-copy').map((p) => p.textContent), [shown, `Attempt 1: ${shown}`]);
});

/** LOGIN_EVENTS with `network` on the result line (TestResult.network). */
function withNetwork(network: unknown): unknown[] {
  return LOGIN_EVENTS.map((e) => {
    const r = e as { type?: string; result?: Record<string, unknown> };
    return r.type === 'result' ? { ...r, result: { ...r.result, network } } : e;
  });
}

test('network panel: counts, slowest requests, hosts and the HAR download; hostile URLs stay text', () => {
  const network = {
    har: 'network.har', total: 3, failed: 2,
    slowest: [
      { method: 'POST', url: `http://api.test/login?q=${HOSTILE}`, status: 500, timeMs: 812.4 },
      { method: 'GET', url: 'http://cdn.test/a.png', status: 0, timeMs: 30 },
      { method: 'GET', url: 'http://api.test/me', status: 200, timeMs: 12 },
    ],
    byHost: { 'cdn.test': 1, 'api.test': 2 },
  };
  const el = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, events: { timeline: buildTimeline(withNetwork(network)), dir: 'tests/login', badLines: 0 } });
  const panel = byClass(el, 'network-panel');
  assert.equal(panel.length, 1);
  assert.equal(panel[0]!.attrs.get('aria-label'), 'Network');
  assert.deepEqual(byClass(el, 'attempt-fact').filter((f) => /Requests|Failed/.test(f.textContent)).map((f) => f.textContent), ['Requests 3', 'Failed 2']);
  const har = byClass(el, 'network-har');
  assert.equal(har.length, 1);
  assert.equal(har[0]!.attrs.get('href'), '/files/tests/login/network.har');
  assert.equal(har[0]!.attrs.get('download'), 'network.har');
  const rows = elements(panel[0], 'tr').map((r) => r.children.map((c) => c.textContent));
  assert.deepEqual(rows, [
    ['Method', 'URL', 'Status', 'Time'],
    ['POST', `http://api.test/login?q=${HOSTILE}`, '500', '812 ms'],
    ['GET', 'http://cdn.test/a.png', 'no response', '30 ms'],
    ['GET', 'http://api.test/me', '200', '12 ms'],
    ['Host', 'Requests'],
    ['api.test', '2'],
    ['cdn.test', '1'],
  ]);
  assertInert(el);
});

test('network panel: a problem is shown, an unknown HAR name is not linked, no capture shows no panel', () => {
  const el = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, events: {
    timeline: buildTimeline(withNetwork({ har: '../summary.json', total: 0, failed: 0, slowest: [], byHost: {}, problem: 'mitmdump exited during the test (code 5)' })), dir: 'tests/login', badLines: 0,
  } });
  assert.equal(byClass(el, 'network-har').length, 0);
  assert.deepEqual(byClass(el, 'network-problem').map((p) => p.textContent), ['Capture incomplete: mitmdump exited during the test (code 5)']);
  const empty = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, events: {
    timeline: buildTimeline(withNetwork({ har: 'network.har', total: 0, failed: 0, slowest: [], byHost: {} })), dir: 'tests/login', badLines: 0,
  } });
  assert.deepEqual(byClass(empty, 'network-empty').map((p) => p.textContent), ['No finished request was recorded. A request never answered is not recorded, and an app that ignores the system proxy (Dart/Flutter HttpClient does) is not seen, so this does not mean it sent none.']);
  const none = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, events: { timeline: buildTimeline(LOGIN_EVENTS), dir: 'tests/login', badLines: 0 } });
  assert.equal(byClass(none, 'network-panel').length, 0);
});

test('network panel: HTTPS that passed through and roles not captured are shown, not as a problem', () => {
  const render = (network: Record<string, unknown>) => renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, events: {
    timeline: buildTimeline(withNetwork({ har: 'network.har', total: 0, failed: 0, slowest: [], byHost: {}, ...network })), dir: 'tests/login', badLines: 0,
  } });
  const el = render({ httpsNotCaptured: { 'api.example.com:443': 3, [`${HOSTILE}:443`]: 1 }, devicesNotCaptured: ['web', 7] });
  assert.equal(byClass(el, 'network-note').length, 1);
  assert.match(byClass(el, 'network-note')[0]!.textContent, /^HTTPS was not captured/);
  assert.deepEqual(byClass(el, 'network-empty').map((p) => p.textContent), ['No finished plain HTTP request was recorded. A request never answered is not recorded, and an app that ignores the system proxy (Dart/Flutter HttpClient does) is not seen, so this does not mean it sent none.']);
  assert.deepEqual(byClass(el, 'network-problem').map((p) => p.textContent), ['Not captured: the device of role web.']);
  assert.deepEqual(elements(byClass(el, 'network-panel')[0], 'tr').map((r) => r.children.map((c) => c.textContent)), [
    ['Host', 'Connections'],
    ['api.example.com:443', '3'],
    [`${HOSTILE}:443`, '1'],
  ]);
  assertInert(el);
  const plain = render({});
  assert.equal(byClass(plain, 'network-note').length, 0);
});

test('network summary parsing caps hosts and slow requests and drops malformed rows', () => {
  const byHost = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`h${String(i).padStart(2, '0')}.test`, i + 1]));
  const slowest = [...Array.from({ length: 7 }, (_, i) => ({ method: 'GET', url: `http://x.test/${i}`, status: 200, timeMs: 100 - i })), { method: 1, url: 'bad' }, 'junk'];
  const r = buildTimeline(withNetwork({ har: 'network.har', total: -1, failed: 'x', slowest, byHost: { ...byHost, 'bad.test': 'many' } })).result!;
  assert.equal(r.network!.total, 0);
  assert.equal(r.network!.failed, 0);
  assert.equal(r.network!.slowest.length, 5);
  assert.equal(r.network!.byHost.length, 20);
  assert.equal(r.network!.byHost[0]!.host, 'h24.test', 'most requests first');
  assert.equal(r.network!.moreHosts, 5);
  assert.equal(buildTimeline(LOGIN_EVENTS).result!.network, null);
});

// ---- A run in progress (no summary.json yet) ----

const PROGRESS: RunProgress = {
  complete: false,
  unfinished: false,
  tests: [
    { id: 'auth/signup[0]', attempts: [{ n: 1, steps: 1, lastStatus: 'failed', result: 'failed' }, { n: 2, steps: 0, lastStatus: null, result: null }] },
    { id: 'login', attempts: [{ n: 1, steps: 3, lastStatus: 'passed', result: 'passed' }] },
  ],
};

test('run list: a run in progress says Running and how many tests started, nothing it cannot know', () => {
  const live: RunListEntry = { id: 'nightly-3', suiteName: '', startedAt: null, durationMs: null, totals: { tests: 2, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 }, costUsd: null, budget: null, inProgress: true };
  const el = renderRunList(doc, [live, toRunListEntry('.', summary)]);
  const rows = elements(el, 'tr').slice(1).map((r) => r.children.map((c) => c.textContent));
  assert.deepEqual(rows[0], ['Run in progressnightly-3', 'NA', 'NA', '2 started', 'NA', 'Running']);
  assert.equal(byClass(el, 'status-pill')[0]!.attrs.get('class'), 'status-pill running');
  assert.equal(rows[1]![3], '1 / 3');
});

test('live run view: the tests started, each one\'s latest attempt, finished steps and status, and the live indicator', () => {
  // A test id is a path, so it has no `/` of its own: the hostile text without them.
  const hostileId = HOSTILE.replace(/\//g, '');
  const el = renderLiveRun(doc, 'nightly-3', { ...PROGRESS, tests: [...PROGRESS.tests, { id: hostileId, attempts: [{ n: 1, steps: 0, lastStatus: null, result: null }] }] });
  assertInert(el, { shown: false });
  assert.ok(nodes(el).some((n) => n.tag === '#text' && n.text === hostileId));
  assert.equal(byClass(el, 'live-indicator').length, 1);
  assert.equal(byClass(el, 'live-indicator')[0]!.attrs.get('role'), 'status');
  const rows = elements(el, 'tr').slice(1).map((r) => r.children.map((c) => c.textContent));
  assert.deepEqual(rows.slice(0, 2), [['auth/signup[0]', '2', '0 finished', 'Running'], ['login', '1', '3 finished', 'Passed']]);
  assert.deepEqual(elements(el, 'a').map((a) => a.attrs.get('href')).slice(0, 3), ['#/', '#/run/nightly-3/test/auth%2Fsignup%5B0%5D', '#/run/nightly-3/test/login']);
  assert.match((el as unknown as FakeNode).textContent, /Run in progress.*3 tests started so far/);
  const empty = renderLiveRun(doc, '.', { complete: false, unfinished: false, tests: [] });
  assert.match((empty as unknown as FakeNode).textContent, /No test has started yet/);
});

test('live test view: running, its steps so far with the running one selected, no verdict or cost guessed', () => {
  const t = PROGRESS.tests[1]!;
  // The file as read mid-step: step 0 done, step 1 started, its next line half written.
  const text = LOGIN_EVENTS.slice(0, 8).map((r) => JSON.stringify(r)).join('\n') + '\n{"type":"agent","ind';
  const { records, badLines } = parseJsonl(text, { partial: true });
  const el = renderTest(doc, {
    runId: 'nightly-3', suiteName: '', test: liveSummaryTest(t), attempts: liveAttempts(t), attempt: 1, live: true,
    events: { timeline: buildTimeline(records), dir: 'tests/login', badLines },
  });
  assertInert(el, { shown: false });
  const text_ = (el as unknown as FakeNode).textContent;
  assert.equal(byClass(el, 'live-indicator').length, 1);
  assert.deepEqual(byClass(el, 'detail-meta-card').map((c) => c.textContent), ['StatusRunning', 'Steps2 recorded']);
  assert.doesNotMatch(text_, /Decided by|Cost|Not executed|could not be read/);
  assert.equal(byClass(el, 'status-pill')[0]!.attrs.get('class'), 'status-pill running');
  // The running step is selected, its icon unfinished.
  const selected = byClass(el, 'is-selected').find((n) => n.tag === 'a')!;
  assert.equal(selected.attrs.get('data-step-index'), '1');
  assert.deepEqual(byClass(el, 'step-icon').map((n) => n.textContent), ['✓', '…']);
  // Before the first line: the page says so and still follows the run.
  const none = renderTest(doc, { runId: 'nightly-3', suiteName: '', test: liveSummaryTest(t), attempts: liveAttempts(t), attempt: 1, live: true, events: { timeline: buildTimeline([]), dir: 'tests/login', badLines: 0 } });
  assert.match((none as unknown as FakeNode).textContent, /No steps were recorded yet/);
  const waiting = renderMessage(doc, 'Test x has not started yet.', true);
  assert.equal(byClass(waiting, 'live-indicator').length, 1);
  assert.equal(byClass(renderMessage(doc, 'Page not found.'), 'live-indicator').length, 0);
});

test('an unfinished run (no events for a while, no summary.json): listed, shown and its tests as unfinished, never as live', () => {
  const stopped: RunListEntry = { id: 'killed', suiteName: '', startedAt: null, durationMs: null, totals: { tests: 2, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 }, costUsd: null, budget: null, unfinished: true };
  const list = renderRunList(doc, [stopped]);
  const row = elements(list, 'tr')[1]!.children.map((c) => c.textContent);
  assert.deepEqual(row, ['Unfinished runkilled', 'NA', 'NA', '2 started', 'NA', 'Unfinished']);
  const run = renderLiveRun(doc, 'killed', { ...PROGRESS, unfinished: true });
  assert.equal(byClass(run, 'live-indicator').length, 0);
  assert.match((run as unknown as FakeNode).textContent, /Unfinished run.*2 tests started; no events for a while/);
  const rows = elements(run, 'tr').slice(1).map((r) => r.children.map((c) => c.textContent));
  // The test still waiting for its result did not finish; the one with a result keeps it.
  assert.deepEqual(rows, [['auth/signup[0]', '2', '0 finished', 'Unfinished'], ['login', '1', '3 finished', 'Passed']]);
  const t = PROGRESS.tests[0]!;
  const el = renderTest(doc, { runId: 'killed', suiteName: '', test: liveSummaryTest(t), attempts: liveAttempts(t), attempt: 2, live: true, unfinished: true, events: { timeline: buildTimeline([]), dir: 'attempts/2/auth/signup[0]', badLines: 0 } });
  assert.equal(byClass(el, 'live-indicator').length, 0);
  assert.deepEqual(byClass(el, 'detail-meta-card').map((c) => c.textContent), ['StatusUnfinished', 'Steps0 recorded']);
  assert.match((el as unknown as FakeNode).textContent, /Unfinished run/);
});

// ---- The recording (`--record-video`) ----

const T0 = 1_765_000_000_000;
/** LOGIN_EVENTS as a recorded attempt writes them: each step-start with its time, then the video. */
const recorded = (...more: unknown[]): unknown[] => {
  const starts = [T0 + 1000, T0 + 6000];
  const lines = LOGIN_EVENTS.map((e) => {
    const r = e as { type?: string; index?: number };
    return r.type === 'step-start' ? { ...r, at: starts[r.index!] } : e;
  });
  return [...lines.slice(0, -1), ...more, lines.at(-1)];
};
const loginView = (records: unknown[], at: { step?: number; shot?: number } = {}): unknown =>
  renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[0]!, events: { timeline: buildTimeline(records), dir: 'tests/login', badLines: 0 }, ...at });

test('test view with a recording: the video from the selected step, its screen over it, each step\'s start in it', () => {
  const el = loginView(recorded({ type: 'video', file: 'video.mp4', startRequestedAt: T0 - 400, startedAt: T0, stopRequestedAt: T0 + 59_000, stoppedAt: T0 + 60_000 }), { step: 1 });
  assertInert(el, { shown: true });
  const [video, ...others] = elements(el, 'video');
  assert.equal(others.length, 0);
  // The times the player places the steps with, once it knows the video's duration.
  assert.deepEqual(Object.fromEntries(video!.attrs), {
    class: 'step-video', src: '/files/tests/login/video.mp4', preload: 'metadata', controls: '', 'aria-label': 'Recording, from step 2',
    'data-start-requested-at': String(T0 - 400), 'data-started-at': String(T0), 'data-stop-requested-at': String(T0 + 59_000), 'data-step-at': String(T0 + 6000),
  });
  // Step 2's own screenshot was left out (a secret): the last one before it is shown over the video.
  const overlay = byClass(el, 'video-overlay');
  assert.deepEqual(overlay.map((n) => [n.tag, n.attrs.get('src')]), [['img', '/files/tests/login/screenshot-0002.png']]);
  assert.deepEqual(byClass(el, 'step-button').map((b) => b.attrs.get('data-step-at')), [String(T0 + 1000), String(T0 + 6000)]);
  assert.equal(byClass(el, 'shot-thumb').filter((n) => n.attrs.get('class')!.includes('is-selected')).length, 0, 'no screenshot chosen');
  // The first step: its own first screenshot.
  const first = loginView(recorded({ type: 'video', file: 'video.mp4', startedAt: T0 }), { step: 0 });
  assert.equal(elements(first, 'video')[0]!.attrs.get('data-step-at'), String(T0 + 1000));
  assert.equal(elements(first, 'video')[0]!.attrs.has('data-stop-requested-at'), false, 'an older runner wrote none');
  assert.equal(elements(first, 'video')[0]!.attrs.has('data-start-requested-at'), false);
  assert.equal(byClass(first, 'video-overlay')[0]!.attrs.get('src'), '/files/tests/login/screenshot-0001.png');
  assert.deepEqual(byClass(first, 'shot-thumb').map((n) => n.attrs.get('href')), ['#/run/./test/login/step/0/shot/0', '#/run/./test/login/step/0/shot/1']);
});

test('test view: a screenshot chosen shows it, with a link back to the recording; no step times, no seek', () => {
  const el = loginView(recorded({ type: 'video', file: 'video.mp4', startedAt: T0 }), { step: 0, shot: 1 });
  assert.equal(elements(el, 'video').length, 0);
  assert.equal(byClass(el, 'shot')[0]!.attrs.get('src'), '/files/tests/login/screenshot-0002.png');
  const back = byClass(el, 'media-note');
  assert.deepEqual(back.map((n) => [n.tag, n.attrs.get('href'), n.textContent]), [['a', '#/run/./test/login/step/0', 'Play the recording from this step']]);
  assert.ok(byClass(el, 'step-button').every((b) => !b.attrs.has('data-step-at')));
  // An older runner wrote no step times: the video plays from the start.
  const old = loginView([...LOGIN_EVENTS.slice(0, -1), { type: 'video', file: 'video.mp4', startedAt: T0 }, LOGIN_EVENTS.at(-1)], { step: 1 });
  assert.equal(elements(old, 'video')[0]!.attrs.has('data-step-at'), false);
  assert.ok(byClass(old, 'step-button').every((b) => !b.attrs.has('data-step-at')));
});

test('test view: a recording left out, or one that failed, is said so; without a recording nothing changes', () => {
  const omitted = loginView(recorded({ type: 'video', omitted: 'secret' }), { step: 0 });
  assert.equal(elements(omitted, 'video').length, 0);
  assert.deepEqual(byClass(omitted, 'media-note').map((n) => n.textContent), ['Recording left out: a secret may have been on screen.']);
  // Left out because a screenshot of the attempt showed a remembered value (the runner's sink).
  const memory = loginView(recorded({ type: 'video', omitted: 'memory' }), { step: 0 });
  assert.equal(elements(memory, 'video').length, 0);
  assert.deepEqual(byClass(memory, 'media-note').map((n) => n.textContent), ['Recording left out: a remembered value was on screen.']);
  const failed = loginView(recorded({ type: 'recording', phase: 'start', message: `screen recording did not start on X: ${HOSTILE}` }), { step: 0 });
  assertInert(failed);
  assert.deepEqual(byClass(failed, 'media-note').map((n) => n.textContent), [`No recording: screen recording did not start on X: ${HOSTILE}`]);
  const plain = loginView(recorded(), { step: 0 });
  assert.equal(elements(plain, 'video').length, 0);
  assert.equal(byClass(plain, 'media-note').length, 0);
  assert.equal(byClass(plain, 'shot')[0]!.attrs.get('src'), '/files/tests/login/screenshot-0002.png', 'the last screenshot, as before');
});

test('test view of a multi-device test: the video of the selected step\'s role', () => {
  const records = [
    ...PAIRING_EVENTS.map((e) => ((e as { type?: string }).type === 'step-start' ? { ...(e as object), at: T0 + 2000 + 1000 * (e as { index: number }).index } : e)),
    { type: 'video', file: 'video-alice.mp4', device: 'alice', startedAt: T0 },
    { type: 'video', file: 'video-bob.mp4', device: 'bob', startedAt: T0 + 500 },
    { type: 'recording', phase: 'stop', device: 'alice', message: 'not shown for bob' },
  ];
  const view = (step: number): unknown => renderTest(doc, { runId: '.', suiteName: 'smoke', test: parseSummary(runSummaryJson(PAIRING_RUN))!.tests[0]!, events: { timeline: buildTimeline(records), dir: 'tests/pairing', badLines: 0 }, step });
  const bob = view(1);
  assert.equal(elements(bob, 'video')[0]!.attrs.get('src'), '/files/tests/pairing/video-bob.mp4');
  assert.equal(elements(bob, 'video')[0]!.attrs.get('data-started-at'), String(T0 + 500));
  assert.equal(elements(bob, 'video')[0]!.attrs.get('data-step-at'), String(T0 + 3000));
  assert.equal(byClass(bob, 'media-note').length, 0);
  const alice = view(0);
  assert.equal(elements(alice, 'video')[0]!.attrs.get('src'), '/files/tests/pairing/video-alice.mp4');
  assert.equal(elements(alice, 'video')[0]!.attrs.get('data-step-at'), String(T0 + 2000));
  // Times of every step, for the shown video.
  assert.deepEqual(byClass(alice, 'step-button').map((b) => b.attrs.get('data-step-at')), [0, 1, 2, 3, 4].map((i) => String(T0 + 2000 + 1000 * i)));
});

test('test view of a multi-device test: a role without a recording shows its own "No recording" note, never another role\'s video', () => {
  const records = [
    ...PAIRING_EVENTS.map((e) => ((e as { type?: string }).type === 'step-start' ? { ...(e as object), at: T0 + 2000 + 1000 * (e as { index: number }).index } : e)),
    { type: 'video', file: 'video-alice.mp4', device: 'alice', startedAt: T0 },
    { type: 'recording', phase: 'start', device: 'bob', message: 'screen recording did not start on role bob (iPhone-1): not supported on real iOS devices' },
  ];
  const view = (step: number): unknown => renderTest(doc, { runId: '.', suiteName: 'smoke', test: parseSummary(runSummaryJson(PAIRING_RUN))!.tests[0]!, events: { timeline: buildTimeline(records), dir: 'tests/pairing', badLines: 0 }, step });
  const bob = view(1);
  assert.equal(elements(bob, 'video').length, 0, 'not alice\'s screen');
  assert.deepEqual(byClass(bob, 'media-note').map((n) => n.textContent), ['No recording: screen recording did not start on role bob (iPhone-1): not supported on real iOS devices']);
  const alice = view(0);
  assert.equal(elements(alice, 'video')[0]!.attrs.get('src'), '/files/tests/pairing/video-alice.mp4');
  assert.equal(byClass(alice, 'media-note').length, 0, 'bob\'s note is not shown for alice');
});

test('run view: names the suite and the flows that say what they are, as text', () => {
  const suite = { name: 'Nightly <checks>', description: 'Runs at night' };
  const flows = [{ flow: 'auth/login', name: 'Sign in' }, { flow: 'quiet' }];
  const s = parseSummary(runSummaryJson({ ...RUN, suite, flows }))!;
  const view = renderRun(doc, '.', s);
  assert.deepEqual(byClass(view, 'analysis-copy').map((n) => n.textContent), [
    'Suite: Nightly <checks> · Runs at night',
    'Flow auth/login: Sign in',
  ]);
  assertInert(view);
  assert.equal('suite' in summary || 'flows' in summary, false);
  assert.equal(byClass(renderRun(doc, '.', summary), 'analysis-card').length, 0);
});
