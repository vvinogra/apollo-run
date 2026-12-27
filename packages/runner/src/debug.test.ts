// Debug lines (openspec/specs/cli-setup, "Debug output of a run"): what a line says of a step, an
// action and a model call, and what it never holds: the text an action types, a prompt, a model's
// reasoning or a command's output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CallRecord } from '@apollo-run/providers';
import type { CompiledTest } from '@apollo-run/spec';
import { MAX_DEBUG_LINE, debugCallLine, debugEventLine, debugLine, stepPhase, tracedRunner } from './debug.js';
import type { TestEvent } from './run-test.js';

const source = { file: 'tests/t.yaml', flows: [] };
const action = (text: string) => ({ kind: 'action' as const, text, source });
const check = (selector: string) => ({ kind: 'assert' as const, assert: { visible: selector }, source });
function compiled(over: Partial<CompiledTest> = {}): CompiledTest {
  return {
    id: 'auth/login', name: 'login', file: 'tests/auth/login.yaml', relativePath: 'auth/login.yaml', tags: [], retries: 0,
    setup: [], steps: [action('Tap Next')], expected_state: [], teardown: [], secrets: [], ...over,
  } as CompiledTest;
}
/** An event as the sink gets it; only the fields a debug line reads. */
const event = (e: unknown): TestEvent => e as TestEvent;

test('a step\'s phase is where runTest plans it: setup, steps, the check, expected_state asserts, teardown', () => {
  const full = compiled({
    setup: [action('Log in')],
    steps: [action('Open the cart'), check('text=Cart')],
    expected_state: [action('The cart is empty'), check('id=total')],
    teardown: [action('Log out')],
  });
  // The last step is not an action, so the expected_state text is judged in a step of its own.
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((i) => stepPhase(full, i)), ['setup', 'steps', 'steps', 'check', 'expected', 'teardown', 'after']);
  const last = compiled({ steps: [action('Open the cart')], expected_state: [action('The cart is empty')] });
  assert.deepEqual([0, 1].map((i) => stepPhase(last, i)), ['steps', 'after']);
  // With no action step, the expected_state text is judged in a step of its own, before the asserts.
  const checkOnly = compiled({ steps: [check('text=Home')], expected_state: [action('The home screen is shown'), check('id=logo')] });
  assert.deepEqual([0, 1, 2, 3].map((i) => stepPhase(checkOnly, i)), ['steps', 'check', 'expected', 'after']);
});

test('a step, its actions and its verdict as debug lines', () => {
  const t = compiled();
  const lines = [
    { type: 'step-start', index: 0, kind: 'action', text: 'Tap Next' },
    { type: 'replay', index: 0, status: 'miss', actions: 0, reason: 'no entry for this step' },
    { type: 'agent', index: 0, source: 'live', event: { type: 'observe', hash: '0123456789abcdef0123', observation: { screenshot: { base64: 'AAAA' }, elements: [{ text: 'SCREEN TEXT' }] } } },
    { type: 'agent', index: 0, source: 'live', event: { type: 'plan', modelId: 'anthropic/claude-sonnet-5-5', decision: { plan: 'THE PLAN', think: 'THE REASONING', decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: 3 } } } } } },
    { type: 'agent', index: 0, source: 'live', event: { type: 'act', action: { type: 'tap', target: { x: 540.4, y: 670.6 } } } },
    { type: 'agent', index: 0, source: 'cache', event: { type: 'act', action: { type: 'swipe', from: { x: 1, y: 2 }, to: { x: 3, y: 4 } } } },
    { type: 'agent', index: 0, source: 'live', event: { type: 'verify', modelId: 'm', verdict: 'passed', reason: 'THE VERIFIER REASON' } },
    { type: 'step-end', step: { index: 0, status: 'passed', durationMs: 1500, actionsUsed: 1, meteredCostUsd: 0.012, message: 'done' } },
    { type: 'assertion', assertion: { index: 1, phase: 'expected', status: 'failed', durationMs: 20, message: 'expected "2", got "1"' } },
  ].map((e) => debugEventLine(t, event(e)));
  assert.deepEqual(lines, [
    'step 1 (steps) action: "Tap Next"',
    'step 1 replay cache: miss (0 actions replayed): "no entry for this step"',
    'step 1 observe: screen 0123456789ab',
    'step 1 plan (anthropic/claude-sonnet-5-5): tap "the Next button"',
    'step 1 act: tap (540, 671)',
    'step 1 (replayed) act: swipe (1, 2) to (3, 4)',
    'step 1 verify (m): passed',
    'step 1 ended: passed in 2s, 1 action, $0.01: "done"',
    'step 2 assert (expected): failed in 20ms: "expected \\"2\\", got \\"1\\""',
  ]);
  assert.doesNotMatch(lines.join('\n'), /THE PLAN|THE REASONING|THE VERIFIER REASON|SCREEN TEXT|AAAA/, 'no reasoning, observation or screenshot');
  assert.equal(debugEventLine(t, event({ type: 'screenshot', index: 0 })), undefined, 'an event a debug log has no use for');
});

test('what an action types is never in a debug line: only how long it is', () => {
  const t = compiled();
  const typed = debugEventLine(t, event({ type: 'agent', index: 0, source: 'live', event: { type: 'act', action: { type: 'input_text', text: 'hunter2-secret' } } }));
  assert.equal(typed, 'step 1 act: input_text (14 characters)');
  const planned = debugEventLine(t, event({ type: 'agent', index: 0, source: 'live', event: { type: 'plan', modelId: 'm', decision: { decision: { status: 'act', action: { type: 'input_text', text: 'hunter2-secret', target: { description: 'the password field' } } } } } }));
  assert.equal(planned, 'step 1 plan (m): input_text "the password field"');
  // A deep link's URL and a location can carry a token or an address: named by type only.
  const link = debugEventLine(t, event({ type: 'agent', index: 0, source: 'live', event: { type: 'act', action: { type: 'open_deep_link', url: 'shop://reset?token=abc123' } } }));
  assert.equal(link, 'step 1 act: open_deep_link');
});

test('a model call: role, model, time, tokens and cost, never the prompt or the reply', () => {
  const record = {
    role: 'planner', modelId: 'anthropic/claude-sonnet-5-5', testId: 'auth/login', step: 'step 1', attempt: 1, durationMs: 1840, priceSource: 'builtin', outcome: 'ok',
    usage: { inputTokens: 5210, outputTokens: 96, cachedInputTokens: 0, costUsd: 0.0171 }, startedAt: '2026-12-20T09:30:00Z',
    prompt: 'THE PROMPT', text: 'THE REPLY',
  } as unknown as CallRecord;
  assert.equal(debugCallLine(record), 'model call: planner anthropic/claude-sonnet-5-5 2s, 5210 in / 96 out, $0.02 (test auth/login, step 1)');
  const odd = debugCallLine({ ...record, attempt: 2, priceSource: 'unknown', outcome: 'invalid', testId: undefined, step: undefined } as unknown as CallRecord);
  assert.equal(odd, 'model call: planner anthropic/claude-sonnet-5-5 2s, 5210 in / 96 out, $0.02 (no price known), repair try 2, invalid');
  assert.doesNotMatch(debugCallLine(record) + odd, /THE PROMPT|THE REPLY/);
});

test('a debug line is one line with no control character, and is cut', () => {
  const line = debugLine(`first\nsecond\r\u001b[2K\u001b[31mred\u0007 ${'x'.repeat(2000)}`);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f]/);
  assert.ok(line.startsWith('first second'));
  assert.equal(line.length, MAX_DEBUG_LINE);
  assert.ok(line.endsWith('…'));
});

test('a traced runner logs each command with how it ended and how long it took, never its output', async () => {
  const lines: string[] = [];
  const run = tracedRunner(async (file, args) => {
    if (file === 'missing-tool') throw Object.assign(new Error('spawn missing-tool ENOENT'), { code: 'ENOENT' });
    if (args[0] === 'boom') throw new Error('the pipe broke');
    return { code: args[0] === 'fail' ? 1 : 0, stdout: 'COMMAND OUTPUT', stderr: 'COMMAND ERRORS', ...(args[0] === 'slow' ? { timedOut: true } : {}) };
  }, (message) => { lines.push(message); }, 'doctor ran');
  assert.deepEqual(await run('/opt/android/platform-tools/adb', ['devices', '-l']), { code: 0, stdout: 'COMMAND OUTPUT', stderr: 'COMMAND ERRORS' }, 'the result passes through');
  assert.equal((await run('xcrun', ['fail'])).code, 1);
  await run('xcrun', ['slow']);
  await assert.rejects(run('missing-tool', ['--version']), /ENOENT/);
  await assert.rejects(run('adb', ['boom']), /the pipe broke/);
  assert.equal(lines.length, 5);
  assert.match(lines[0]!, /^doctor ran: adb devices -l: exit 0 in \d+ms$/, 'the program by its name, not its path');
  assert.match(lines[1]!, /^doctor ran: xcrun fail: exit 1 in \d+ms$/);
  assert.match(lines[2]!, /^doctor ran: xcrun slow: exit 0 \(timed out\) in \d+ms$/);
  assert.match(lines[3]!, /^doctor ran: missing-tool --version: not found in \d+ms$/);
  assert.match(lines[4]!, /^doctor ran: adb boom: failed \(the pipe broke\) in \d+ms$/);
  assert.doesNotMatch(lines.join('\n'), /COMMAND OUTPUT|COMMAND ERRORS/);
});
