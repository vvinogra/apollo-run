// What a test's earlier steps did and noted, told to its later steps (openspec/changes/carry-step-memory):
// compiled tests run through runTest against a fake app with a scripted fake planner, reading what it was sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { MemoryReplayCache, type CachedStep } from '@apollo-run/replay';
import type { CompiledTest, ResolvedStep } from '@apollo-run/spec';
import { RunBudget } from './budget.js';
import { runTest, type RunTestInput, type TestResult } from './run-test.js';

const spec: FakeAppSpec = {
  appId: SHOP_APP,
  start: 'main',
  screens: {
    main: {
      render: (app) => [
        { key: 'count', className: 'android.widget.TextView', id: 'count', text: `Count: ${Number(app.data.count ?? 0)}`, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
        { key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 }, onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 1; } },
      ],
    },
  },
};
const NEXT = new FakeApp(spec).find('next').index;
const base = { plan: '[→ step]', think: 'thinking' };
const tap = (): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } });
const done = (notes = ''): FakeStep => reply({ ...base, notes, decision: { status: 'done', reason: 'done' } });
const fail = (): FakeStep => reply({ ...base, decision: { status: 'failed', reason: 'Expected: 1. Actual: 2.', severity: 'major' } });

const source = { file: 'tests/t.yaml', flows: [] };
const step = (text: string): ResolvedStep => ({ kind: 'action', text, source });
function compiled(steps: ResolvedStep[], extra: Partial<CompiledTest> = {}): CompiledTest {
  return { id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0, setup: [], steps, expected_state: [], teardown: [], secrets: [], ...extra };
}

/** Run `t` and return its result with the text of every prompt, by call. */
async function run(t: CompiledTest, planner: FakeStep[], extra: Partial<RunTestInput> = {}): Promise<{ res: TestResult; sent: string[] }> {
  const budget = new RunBudget({}).startTest(t);
  const { llm, calls } = fakeLlm({ planner });
  const res = await runTest({ test: t, driver: new FakeApp(spec), llm: () => llm, budget, sink: { finish: () => {} }, appIds: [SHOP_APP], platform: 'android', ...extra });
  const sent = calls.map((c) => (c.options.prompt as { role: string; content: string | { type: string; text?: string }[] }[])
    .filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join('\n'))).join('\n'));
  return { res, sent };
}

test('a later step is told the earlier steps and the notes their planners ended with', async () => {
  const t = compiled([step('Tap Next'), step('Check the count'), step('Compare the count with COUNT')], { setup: [step('Open the app')] });
  const { res, sent } = await run(t, [done(), tap(), done('COUNT=1'), done(), done()]);
  assert.equal(res.status, 'passed', res.message);
  assert.doesNotMatch(sent[0]!, /Earlier steps|earlier steps/, 'the first step has none');
  assert.match(sent[1]!, /already run[^\n]*\n1\. Open the app\n/);
  assert.doesNotMatch(sent[2]!, /Notes kept from earlier steps/, 'its own step\'s notes are not earlier ones');
  assert.match(sent[3]!, /1\. Open the app\n2\. Tap Next\n/);
  assert.match(sent[3]!, /Step 2: "COUNT=1"/);
  assert.match(sent[4]!, /3\. Check the count\n\nNotes kept from earlier steps[^\n]*\nStep 2: "COUNT=1"/);
  assert.equal(res.steps[1]!.result?.notes, 'COUNT=1');
});

test('teardown steps are told too, including a step that failed; a retry starts with no memory', async () => {
  const t = compiled([step('Add the item'), step('Verify it')], { teardown: [step('Delete the item you added')] });
  const script = () => [done('ITEM=Milk'), fail(), done()];
  const first = await run(t, script());
  assert.equal(first.res.status, 'failed');
  assert.match(first.sent[2]!, /1\. Add the item\n2\. Verify it \(failed\)\n/);
  assert.match(first.sent[2]!, /Step 1: "ITEM=Milk"/);
  const again = await run(t, script());
  assert.doesNotMatch(again.sent[0]!, /ITEM=Milk/);
});

test('a step that passes notes on is not cached, so a later run writes them again; notes of the last step change nothing', async () => {
  const store = new MemoryReplayCache({ warn: () => {} });
  const cached = (): number[] => [...store.raw.values()].flatMap((f) => (JSON.parse(f) as { steps: CachedStep[] }).steps).map((s) => s.index).sort();
  const t = compiled([step('Tap Next'), step('Tap Next again'), step('Tap Next once more')]);
  const script = () => [tap(), done('COUNT=1'), tap(), done(), tap(), done('COUNT=3')];
  const first = await run(t, script(), { cache: { store, appVersion: '1' } });
  assert.equal(first.res.status, 'passed', first.res.message);
  assert.deepEqual(cached(), [1, 2]);
  // The second run runs step 1 live (two planner calls) and replays steps 2 and 3 with no model call.
  const second = await run(t, [tap(), done('COUNT=1')], { cache: { store, appVersion: '1' } });
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.sent.length, 2);
  assert.deepEqual(second.res.cache, { hits: 2, misses: 1, healQueued: 0, healed: 0 });
});
