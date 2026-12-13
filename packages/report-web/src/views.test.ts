import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSummaryJson } from '@appolo/runner';
import { buildTimeline, parseSummary, type RunListEntry } from './app/model.js';
import { renderRun, renderRunList, renderTest, type Doc } from './app/views.js';
import { HOSTILE, LOGIN_EVENTS, RUN } from './test-helpers.js';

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

/** Hostile text only ever lands in text nodes; no element or event handler comes from data. */
function assertInert(el: unknown): void {
  const all = nodes(el);
  assert.ok(all.some((n) => n.tag === '#text' && n.text!.includes(HOSTILE)), 'the hostile text is shown');
  assert.equal(all.filter((n) => n.tag === 'script').length, 0);
  for (const n of all) {
    for (const [k, v] of n.attrs) {
      assert.ok(!/^on/i.test(k), `event handler attribute ${k}`);
      assert.ok(!v.includes('<'), `markup in attribute ${k}=${v}`);
    }
  }
  for (const img of elements(el, 'img')) assert.match(img.attrs.get('src')!, /^\/files\//);
  for (const a of elements(el, 'a')) assert.match(a.attrs.get('href')!, /^#\//);
}

const summary = parseSummary(runSummaryJson(RUN))!;

test('run list links each run', () => {
  const runs: RunListEntry[] = [{ id: '.', suiteName: HOSTILE, startedAt: '2026-12-13T10:00:00Z', durationMs: 1000, totals: summary.totals }];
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
  assert.match((el as unknown as FakeNode).textContent, /a secret may be on screen/);
});

test('test view without events', () => {
  const el = renderTest(doc, { runId: '.', suiteName: 'smoke', test: summary.tests[2]! });
  assert.match((el as unknown as FakeNode).textContent, /No events were recorded/);
  assert.equal(elements(el, 'img').length, 0);
});
