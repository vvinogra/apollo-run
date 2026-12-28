// What a test's earlier steps did and kept, told to its later steps (openspec/changes/carry-step-memory):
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
const done = (keep = ''): FakeStep => reply({ ...base, keep, decision: { status: 'done', reason: 'done' } });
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

test('a later step is told the earlier steps and what their planners kept', async () => {
  const t = compiled([step('Tap Next'), step('Check the count'), step('Compare the count with COUNT')], { setup: [step('Open the app')] });
  const { res, sent } = await run(t, [done(), tap(), done('COUNT=1'), done(), done()]);
  assert.equal(res.status, 'passed', res.message);
  assert.doesNotMatch(sent[0]!, /Earlier steps|earlier steps/, 'the first step has none');
  assert.match(sent[1]!, /already run[^\n]*\n1\. Open the app\n/);
  assert.doesNotMatch(sent[2]!, /Kept from earlier steps/, 'what its own step keeps is not earlier');
  assert.match(sent[3]!, /1\. Open the app\n2\. Tap Next\n/);
  assert.match(sent[3]!, /Step 2: "COUNT=1"/);
  assert.match(sent[4]!, /3\. Check the count\n\nKept from earlier steps[^\n]*\nStep 2: "COUNT=1"/);
  assert.equal(res.steps[1]!.result?.keep, 'COUNT=1');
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

const cacheOf = () => {
  const store = new MemoryReplayCache({ warn: () => {} });
  const cached = (): number[] => [...store.raw.values()].flatMap((f) => (JSON.parse(f) as { steps: CachedStep[] }).steps).map((s) => s.index).sort();
  return { store, cached, cache: { cache: { store, appVersion: '1' } } };
};

test('a step that keeps a value, and every step given one, runs live and is not cached', async () => {
  const { cached, cache } = cacheOf();
  const t = compiled([step('Tap Next'), step('Tap Next and remember the count'), step('Tap Next once more')]);
  const script = (count: string) => [tap(), done(), tap(), done(count), tap(), done()];
  const first = await run(t, script('COUNT=2'), cache);
  assert.equal(first.res.status, 'passed', first.res.message);
  assert.deepEqual(cached(), [0]);
  // The second run replays step 1 and runs the other two live, so the last one is told this run's value.
  const second = await run(t, script('COUNT=7').slice(2), cache);
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.sent.length, 4);
  assert.match(second.sent[2]!, /Step 2: "COUNT=7"/);
  assert.doesNotMatch(second.sent.join('\n'), /COUNT=2/);
  assert.deepEqual(second.res.cache, { hits: 1, misses: 2, healQueued: 0, healed: 0 }, 'step 2 is looked up and has no entry; step 3 is not looked up and counts as live');
  assert.match(second.res.steps[2]!.replay?.reason ?? '', /kept values/);
});

test('a step that keeps nothing is cached as before, scratch notes or not', async () => {
  const { cached, cache } = cacheOf();
  const t = compiled([step('Tap Next'), step('Tap Next again')]);
  const noted = reply({ ...base, notes: 'one item before', decision: { status: 'done', reason: 'done' } });
  const first = await run(t, [tap(), noted, tap(), done()], cache);
  assert.equal(first.res.status, 'passed', first.res.message);
  assert.deepEqual(cached(), [0, 1]);
});

test('a value kept by the last step is read again when a step is added after it', async () => {
  const { cached, cache } = cacheOf();
  const one = compiled([step('Tap Next and remember the count')]);
  await run(one, [tap(), done('COUNT=1')], cache);
  assert.deepEqual(cached(), []);
  const two = compiled([step('Tap Next and remember the count'), step('Check the count is COUNT')]);
  const again = await run(two, [tap(), done('COUNT=1'), done()], cache);
  assert.match(again.sent[2]!, /Step 1: "COUNT=1"/);
});

test('later steps are told the values that were filled in, and nothing of a step that never started', async () => {
  const t = compiled(
    [{ kind: 'remember', as: 'label', selector: 'id:count', source }, step('Add ${memory.label} to the list'), step('Delete what you just added')],
    { memory: ['label'] },
  );
  const filled = await run(t, [done(), done()]);
  assert.equal(filled.res.status, 'passed', filled.res.message);
  assert.match(filled.sent[1]!, /2\. Add Count: 0 to the list\n/);
  assert.doesNotMatch(filled.sent[1]!, /\$\{memory/);
  // The action budget is used up before the second step: it is not listed as run.
  const capped = compiled([step('Tap Next'), step('Add the item Milk')], { max_actions: 1, teardown: [step('Delete what you added')] });
  const { sent, res } = await run(capped, [tap(), done(), done()]);
  assert.equal(res.status, 'error');
  assert.match(sent.at(-1)!, /1\. Tap Next\n/);
  assert.doesNotMatch(sent.at(-1)!, /Add the item Milk/);
});

test('the check after a replay is told the replayed step too', async () => {
  const { cache } = cacheOf();
  const t = compiled([step('Add the item Milk'), step('Add the item Bread')], { expected_state: [step('The item you added last is at the top')] });
  const first = await run(t, [tap(), done(), tap(), done(), done()], cache);
  assert.equal(first.res.status, 'passed', first.res.message);
  const second = await run(t, [done()], cache);
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.match(second.sent[0]!, /1\. Add the item Milk\n2\. Add the item Bread\n/);
});
