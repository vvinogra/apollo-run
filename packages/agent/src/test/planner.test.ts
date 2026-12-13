import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StructuredOutputError, toProviderJsonSchema } from '@appolo/providers';
import { plan, plannerSystemPrompt, PlannerDecision } from '../planner.js';
import { ACTION_VARIANTS } from '../intents.js';
import { fakeLlm, node, observation, PLANNER_MODEL, promptOf, reply, signal } from './support.js';

const screen = observation([node({ index: 4, role: 'android.widget.Button', text: 'Sign in' })]);
const base = { plan: '[→ Sign in]', think: 'The Sign in button is visible.' };

test('planner returns an action intent with a target description and index', async () => {
  const action = { type: 'tap', target: { description: 'the Sign in button at the bottom', index: 4 } };
  const { llm, calls } = fakeLlm({ planner: [reply({ ...base, decision: { status: 'act', action } })] });
  const res = await plan({ llm, goal: 'Sign in', history: [], observation: screen, signal: signal(), platform: 'android' });
  assert.deepEqual(res.decision.decision, { status: 'act', action });
  assert.equal(res.modelId, PLANNER_MODEL);
  assert.equal(res.attempts, 1);
  assert.ok(res.usage.inputTokens > 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.modelId, PLANNER_MODEL);
  const sent = promptOf(calls[0]!);
  assert.match(sent, /\[4\] Button \\"Sign in\\"/);
  assert.match(sent, /"type":"file"/); // the screenshot went as an image part
});

test('planner returns done and failed verdicts with reasons', async () => {
  const { llm } = fakeLlm({
    planner: [
      reply({ ...base, decision: { status: 'done', reason: 'Home screen shows "Hi, Ana".' } }),
      reply({ ...base, decision: { status: 'failed', reason: 'Expected: home. Actual: "Server Error 500".', severity: 'critical' } }),
    ],
  });
  const done = await plan({ llm, goal: 'Sign in', observation: screen, signal: signal() });
  assert.deepEqual(done.decision.decision, { status: 'done', reason: 'Home screen shows "Hi, Ana".' });
  const failed = await plan({ llm, goal: 'Sign in', observation: screen, signal: signal() });
  assert.equal(failed.decision.decision.status, 'failed');
  assert.equal(failed.decision.decision.status === 'failed' && failed.decision.decision.severity, 'critical');
});

test('every action kind validates, including non-target ones', () => {
  const samples: unknown[] = [
    { type: 'input_text', text: '${secrets.password}', clear: true },
    { type: 'swipe', direction: 'up' },
    { type: 'drag', target: { description: 'card A' }, to: { description: 'column Done' } },
    { type: 'back' },
    { type: 'deep_link', url: 'app://orders/${secrets.order}' },
    { type: 'set_permissions', appId: 'com.example', permissions: { camera: 'grant' } },
    { type: 'wait', seconds: 3 },
  ];
  for (const action of samples) assert.ok(PlannerDecision.safeParse({ ...base, decision: { status: 'act', action } }).success, JSON.stringify(action));
  for (const bad of [{ type: 'tap' }, { type: 'tap', target: { description: ' ' } }, { type: 'wait', seconds: 0 }, { type: 'shell', cmd: 'rm' }]) {
    assert.equal(PlannerDecision.safeParse({ ...base, decision: { status: 'act', action: bad } }).success, false, JSON.stringify(bad));
  }
});

test('one source of truth: the prompt shows the JSON schema generated from the Zod validator and every action', () => {
  const system = plannerSystemPrompt('ios');
  assert.ok(system.includes(JSON.stringify(toProviderJsonSchema(PlannerDecision))));
  for (const v of ACTION_VARIANTS) assert.ok(system.includes(`\`${v.shape.type.value}\``), v.shape.type.value);
  assert.doesNotMatch(system, /\{\{|Modified by appolo-run/);
  assert.match(system, /on a real iOS device/);
});

test('secrets: real values are scrubbed from goal, history and screen; placeholders reach the model verbatim', async () => {
  const scrub = (t: string) => t.replaceAll('s3cr3t-pa55word', '${secrets.password}');
  const filled = observation([node({ index: 2, role: 'EditText', text: 's3cr3t-pa55word', editable: true })]);
  const { llm, calls } = fakeLlm({ planner: [reply({ ...base, decision: { status: 'act', action: { type: 'input_text', text: '${secrets.password}' } } })] });
  const res = await plan({
    llm,
    goal: 'Type ${secrets.password} into Password',
    history: ['input_text s3cr3t-pa55word -> ok'],
    observation: filled,
    signal: signal(),
    scrub,
  });
  const sent = promptOf(calls[0]!);
  assert.doesNotMatch(sent, /s3cr3t/);
  assert.match(sent, /Type \$\{secrets\.password\} into Password/);
  assert.match(sent, /1\. input_text \$\{secrets\.password\} -> ok/);
  assert.deepEqual(res.decision.decision, { status: 'act', action: { type: 'input_text', text: '${secrets.password}' } });
});

test('previous observation adds a second screenshot before the current one', async () => {
  const { llm, calls } = fakeLlm({ planner: [reply({ ...base, decision: { status: 'done', reason: 'ok' } })] });
  await plan({ llm, goal: 'g', observation: screen, previousObservation: observation([]), signal: signal() });
  assert.equal(promptOf(calls[0]!).match(/"type":"file"/g)?.length, 2);
});

test('invalid model output surfaces StructuredOutputError after the providers repair retry', async () => {
  const { llm, calls } = fakeLlm({
    planner: [reply({ ...base, decision: { status: 'act', action: { type: 'teleport' } } }), { text: 'not json at all' }],
  });
  await assert.rejects(plan({ llm, goal: 'g', observation: screen, signal: signal() }), (e: unknown) => e instanceof StructuredOutputError && e.validationErrors.length === 2);
  assert.equal(calls.length, 2);
});

test('the caller signal reaches the model call', async () => {
  const ac = new AbortController();
  const { llm, calls } = fakeLlm({ planner: ['hang'] });
  const pending = plan({ llm, goal: 'g', observation: screen, signal: ac.signal });
  setTimeout(() => ac.abort(new Error('test cancelled')), 10);
  await assert.rejects(pending, (e: unknown) => (e as Error).name === 'AbortError');
  assert.equal(calls[0]!.options.abortSignal?.aborted, true);
});
