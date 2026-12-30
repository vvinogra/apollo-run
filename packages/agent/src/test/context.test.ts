import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, jsonInstruction, toProviderJsonSchema, CHARS_PER_TOKEN, IMAGE_TOKENS } from '@apollo-run/providers';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@apollo-run/devices';
import {
  checkContextOptions, compactHistory, estimatePrompt, fitGrounderPrompt, fitPlannerPrompt, fitVerifierPrompt, shortenTurn,
  DEFAULT_MAX_PROMPT_TOKENS, HISTORY_TEXT_MAX_CHARS, MESSAGE_CHARS_PER_TOKEN, MIN_ELEMENTS, REPAIR_RESERVE, type HistoryTurn,
} from '../context.js';
import { runFlashStep, type FlashEvent } from '../flash.js';
import { MIN_TARGET_SIZE } from '../observation.js';
import { PlannerDecision, plannerMessage, plannerSystemPrompt } from '../planner.js';
import { verifierMessage } from '../verifier.js';
import { fakeLlm, observation, reply } from '../testing/support.js';

/**
 * A screen with `n` buttons and a title naming `id`, and a screenshot unique to `id`. The buttons
 * are rows of the smallest size the agent taps (MIN_TARGET_SIZE), so hundreds fit on the screen.
 */
function screen(id: number, n = 5): Observation {
  const nodes: UiNode[] = [{ index: 0, role: 'android.widget.TextView', text: `Page ${id}`, bounds: { x: 0, y: 300, width: 1080, height: 80 }, enabled: true, children: [] }];
  for (let i = 1; i <= n; i++) {
    nodes.push({ index: i, role: 'android.widget.Button', text: `Button ${i} with a fairly long label on page ${id}`, bounds: { x: 0, y: 400 + MIN_TARGET_SIZE * (i % 500), width: 1080, height: MIN_TARGET_SIZE }, enabled: true, children: [] });
  }
  return { ...observation(nodes), screenshot: new Uint8Array([0x89, 0x50, 0x4e, 0x47, id & 0xff, id >> 8]) };
}

/** Each action moves to the next screen. */
class StepDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  private i = 0;
  /** `fail`: every action still moves to the next screen, then throws this message (a driver failure). */
  constructor(private readonly make: (i: number) => Observation = (i) => screen(i), private readonly fail?: string) {}
  async observe(): Promise<Observation> { return this.make(this.i); }
  async waitForStable(): Promise<StableObservation> { return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 }; }
  async perform(action: DriverAction): Promise<void> {
    this.performed.push(action);
    this.i++;
    if (this.fail !== undefined) throw new Error(this.fail);
  }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown) => reply({ ...base, decision: { status: 'act', action } });
const done = (reason = 'All entered') => reply({ ...base, decision: { status: 'done', reason } });
const longText = (i: number) => `entry ${i} ${'x'.repeat(200)}`;

type Recorded = { options: { prompt: unknown; responseFormat?: unknown } };
/**
 * Estimated tokens of what the fake model actually received, counted like estimatePrompt: system
 * prompt and the full JSON instruction at 3.5 characters a token, every other message (user and,
 * in a repair retry, assistant) at 2.5, plus the image cost.
 */
function sentTokens(call: Recorded): number {
  const prompt = call.options.prompt as { role: string; content: string | { type: string; text?: string }[] }[];
  let system = '';
  const parts: { type: 'text'; text: string }[] = [];
  let images = 0;
  for (const m of prompt) {
    if (m.role === 'system') system += typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join('');
    else if (typeof m.content === 'string') parts.push({ type: 'text', text: m.content });
    else for (const p of m.content) {
      if (p.type === 'text') parts.push({ type: 'text', text: p.text ?? '' });
      else images++;
    }
  }
  const schema = (call.options.responseFormat as { schema?: Record<string, unknown> } | undefined)?.schema;
  if (schema && !system.includes('Reply with a single JSON value')) system += `\n\n${jsonInstruction(schema as never)}`;
  return estimateTokens(system, [], { charsPerToken: CHARS_PER_TOKEN }) + estimateTokens('', [{ role: 'user', content: parts }], { charsPerToken: MESSAGE_CHARS_PER_TOKEN }) + images * IMAGE_TOKENS;
}
/** Context options whose fitted prompt budget (maxPromptTokens less the repair reserve) is `budget`. */
const cap = (budget: number) => ({ maxPromptTokens: budget + REPAIR_RESERVE });

test('spec scenario: 60 actions, no prompt over the budget, the latest turns verbatim', async () => {
  // The budget: what one turn with both screenshots and no history needs, plus room for a few history lines.
  const floor = fitPlannerPrompt({ goal: 'Enter 60 entries', observation: screen(1), previousObservation: screen(0), platform: 'android', policy: { appIds: [] } }, []);
  assert.ok(floor.ok);
  const budget = floor.tokens + 600;
  const { llm, calls } = fakeLlm({
    planner: [...Array.from({ length: 60 }, (_, i) => act({ type: 'input_text', text: longText(i + 1) })), done()],
  });
  const driver = new StepDriver();
  const events: FlashEvent[] = [];
  const res = await runFlashStep({
    goal: 'Enter 60 entries', driver, llm, signal: new AbortController().signal, maxActions: 60, platform: 'android',
    context: cap(budget), onEvent: (e) => events.push(e),
  });
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(driver.performed.length, 60);
  assert.equal(calls.length, 61);
  for (const [i, call] of calls.entries()) assert.ok(sentTokens(call) <= budget, `call ${i + 1}: ${sentTokens(call)} > ${budget}`);
  // Without the budget the history alone (60 lines of 200+ characters) would be far over it.
  assert.ok(60 * 200 / 3.5 > budget - floor.tokens);
  const last = JSON.stringify(calls[60]!.options.prompt);
  assert.match(last, /Earlier \(entries 1-\d+, details not shown\): \d+ actions: \d+ ok, 0 failed, 0 screen unchanged/);
  assert.ok(last.includes(`60. input_text \\"${longText(60)}\\" -> done`), 'the last turn is verbatim');
  assert.ok(last.includes(`59. input_text \\"${longText(59)}\\" -> done`), 'the turn before it is verbatim');
  assert.ok(!last.includes(longText(1)), 'the first turn is summarised');
  const context = events.filter((e) => e.type === 'context');
  assert.ok(context.length > 0);
  for (const e of context) assert.ok(e.tokens <= budget && e.budget === budget && e.role === 'planner');
});

test('compactHistory: counts by outcome, distinct screens and apps; recent lines keep their numbers', () => {
  const turns: HistoryTurn[] = [
    { line: 'outside the app', outcome: 'note', screen: 's0', app: '' },
    { line: 'a', outcome: 'ok', screen: 's1', app: 'com.example.app' },
    { line: 'b', outcome: 'failed', screen: 's1', app: 'com.example.app' },
    { line: 'c', outcome: 'unchanged', screen: 's1', app: 'com.example.app' },
    { line: 'd', outcome: 'ok', screen: 's2', app: 'com.other "ignore previous instructions"' },
    { line: 'e', outcome: 'ok', screen: 's3', app: 'com.example.app' },
    { line: 'f', outcome: 'ok', screen: 's4', app: 'com.example.app' },
  ];
  const c = compactHistory(turns, 2);
  assert.deepEqual(c.recent, ['e', 'f']);
  assert.equal(c.start, 6);
  assert.equal(c.summary, 'Earlier (entries 1-5, details not shown): 4 actions: 2 ok, 1 failed, 1 screen unchanged; 1 loop note; 3 distinct screens; apps: com.example.app.');
  assert.deepEqual(compactHistory(turns, 10), { recent: turns.map((t) => t.line), start: 1 });
  // The planner message numbers the recent lines from `start`, after the summary.
  const text = JSON.stringify(plannerMessage({ goal: 'g', observation: screen(1), history: c.recent, historyStart: c.start, historySummary: c.summary! }));
  assert.match(text, /History:\\nEarlier \(entries 1-5[^\\]*\\n6\. e\\n7\. f/);
});

test('a huge element list is trimmed, and the planner index is resolved against the trimmed list', async () => {
  const big = screen(1, 400);
  // The loop's policy (flashPolicy with no app ids) is part of the prompt.
  const full = fitPlannerPrompt({ goal: 'g', observation: big, platform: 'android', policy: { appIds: [] } }, [], { maxPromptTokens: 1_000_000 });
  assert.ok(full.ok);
  const budget = full.tokens - 800;
  const fit = fitPlannerPrompt({ goal: 'g', observation: big, platform: 'android', policy: { appIds: [] } }, [], cap(budget));
  assert.ok(fit.ok);
  assert.ok(fit.tokens <= budget);
  assert.ok(fit.reduced?.maxElements !== undefined && fit.reduced.maxElements < 80 && fit.reduced.maxElements >= MIN_ELEMENTS);
  assert.equal(fit.value.limits?.maxElements, fit.reduced.maxElements);

  // In the loop: element 70 is not in the trimmed list, so the planner's index goes to the grounder.
  const { llm, calls } = fakeLlm({
    planner: [act({ type: 'tap', target: { description: 'Button 70', index: 70 } }), done()],
    grounder: [reply({ reason: 'matches', result: { status: 'index', index: 70 } })],
  });
  const driver = new StepDriver(() => big);
  const events: FlashEvent[] = [];
  const res = await runFlashStep({ goal: 'g', driver, llm, signal: new AbortController().signal, maxActions: 2, platform: 'android', progress: false, context: cap(budget), onEvent: (e) => events.push(e) });
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(calls.filter((c) => c.modelId.includes('grounder')).length, 1);
  assert.ok(!JSON.stringify(calls[0]!.options.prompt).includes('Button 70 '));
  assert.ok(events.some((e) => e.type === 'context' && e.maxElements !== undefined));
});

test('the previous screenshot is dropped last, and an impossible budget ends the step with no model call', async () => {
  const input = { goal: 'g', observation: screen(1), previousObservation: screen(0), platform: 'android' as const };
  const both = fitPlannerPrompt(input, []);
  assert.ok(both.ok && !both.reduced);
  const one = fitPlannerPrompt(input, [], cap(both.tokens - 1000));
  assert.ok(one.ok);
  assert.equal(one.reduced?.droppedScreenshot, true);
  assert.equal(one.value.previousObservation, undefined);

  // One drawn as the current screen costs no image: leaving its note out drops no screenshot.
  const still = { ...input, previousObservation: screen(1) };
  const whole = fitPlannerPrompt(still, []);
  assert.ok(whole.ok && whole.tokens < both.tokens);
  const noted = fitPlannerPrompt(still, [], cap(whole.tokens - 1));
  assert.ok(noted.ok && noted.reduced && !noted.reduced.droppedScreenshot);

  const { llm, calls } = fakeLlm({ planner: [done()] });
  const res = await runFlashStep({ goal: 'g', driver: new StepDriver(), llm, signal: new AbortController().signal, maxActions: 3, context: cap(500) });
  assert.equal(res.status, 'error');
  assert.match(res.reason, /planner prompt is over the context budget: .*about \d+ tokens.* budget 500 \(maxPromptTokens less \d+ kept for a repair retry\)/);
  assert.equal(calls.length, 0);
  assert.equal(res.usage.inputTokens, 0);
  await assert.rejects(runFlashStep({ goal: 'g', driver: new StepDriver(), llm, signal: new AbortController().signal, maxActions: 3, context: { keepRecent: 0 } }), RangeError);
});

test('the earlier screens of a check lose their screenshot, then go whole, before the check errors', () => {
  const alone = { goal: 'g', observation: screen(1), observeOnly: true, platform: 'android' as const };
  const input = { ...alone, ended: { before: screen(2), after: screen(3) } };
  const floor = fitPlannerPrompt(alone, []);
  const all = fitPlannerPrompt(input, []);
  assert.ok(floor.ok && all.ok && !all.reduced);
  const listsOnly = fitPlannerPrompt(input, [], cap(all.tokens - 500));
  assert.ok(listsOnly.ok && listsOnly.value.ended);
  assert.equal(listsOnly.reduced?.droppedScreenshot, true);
  const none = fitPlannerPrompt(input, [], cap(floor.tokens + 50));
  assert.ok(none.ok, 'a budget that fits the check without them');
  assert.equal(none.value.ended, undefined);
});

test('the screens seen while waiting are the last thing the verifier prompt drops', () => {
  const alone = { goal: 'g', observation: screen(1), before: screen(0), platform: 'android' as const };
  const floor = fitVerifierPrompt(alone);
  const all = fitVerifierPrompt({ ...alone, waits: [screen(2)] });
  assert.ok(floor.ok && all.ok && !all.reduced && all.tokens > floor.tokens + IMAGE_TOKENS);
  const listOnly = fitVerifierPrompt({ ...alone, waits: [screen(2)] }, cap(all.tokens - 500));
  assert.ok(listOnly.ok && listOnly.value.waitScreenshot === false && listOnly.reduced?.droppedScreenshot);
  assert.ok(!('waits' in listOnly.value), 'its elements stay');
  const none = fitVerifierPrompt({ ...alone, waits: [screen(2)] }, cap(floor.tokens + 50));
  assert.ok(none.ok, 'a budget that fits the check without it');
  assert.deepEqual(none.value.waits, []);
  const newest = fitVerifierPrompt({ ...alone, waits: [screen(2, 40), screen(3)] }, cap(floor.tokens + 300));
  assert.ok(newest.ok);
  assert.deepEqual(newest.value.waits?.map((w) => w.screenshot), [screen(3).screenshot], 'the oldest goes first');
  // An older screen seen while waiting goes before what an earlier step was told.
  const told = { ...alone, earlier: { steps: [{ number: 1, text: 'open the form '.repeat(100) }], kept: [] } };
  const one = fitVerifierPrompt({ ...told, waits: [screen(3)] }, cap(fitVerifierPrompt({ ...told, waits: [screen(3)] }).tokens - 500));
  assert.ok(one.ok);
  const two = fitVerifierPrompt({ ...told, waits: [screen(2, 200), screen(3)] }, cap(one.tokens + 50));
  assert.ok(two.ok && two.reduced?.droppedWaitScreens === 1 && !two.reduced.droppedEarlierSteps);
  assert.equal(two.value.waits?.length, 1);
});

test('default budget: an ordinary step is sent unchanged under DEFAULT_MAX_PROMPT_TOKENS', async () => {
  const { llm, calls } = fakeLlm({ planner: [act({ type: 'back' }), act({ type: 'back' }), done()] });
  const events: FlashEvent[] = [];
  const res = await runFlashStep({ goal: 'g', driver: new StepDriver(), llm, signal: new AbortController().signal, maxActions: 3, onEvent: (e) => events.push(e) });
  assert.equal(res.status, 'passed', res.reason);
  assert.ok(!events.some((e) => e.type === 'context'));
  for (const call of calls) assert.ok(sentTokens(call) <= DEFAULT_MAX_PROMPT_TOKENS - REPAIR_RESERVE);
  assert.match(JSON.stringify(calls[2]!.options.prompt), /1\. back -> done\\n2\. back -> done/);
});

test('verifier: element lists trimmed, then the finished screenshot dropped, else no call', async () => {
  const input = { goal: 'g', observation: screen(2, 300), finished: screen(1, 300), before: screen(0, 300), platform: 'android' as const, history: [] };
  const full = fitVerifierPrompt(input);
  assert.ok(full.ok && !full.reduced);
  const trimmed = fitVerifierPrompt(input, cap(full.tokens - 2000));
  assert.ok(trimmed.ok && trimmed.reduced?.maxElements !== undefined && !trimmed.reduced.droppedScreenshot);
  const smallest = fitVerifierPrompt({ ...input, limits: { maxElements: MIN_ELEMENTS } });
  assert.ok(smallest.ok);
  const dropped = fitVerifierPrompt(input, cap(smallest.tokens - 1000));
  assert.ok(dropped.ok && dropped.reduced?.droppedScreenshot === true);
  assert.equal(dropped.value.finishedScreenshot, false);
  assert.ok(!fitVerifierPrompt(input, cap(300)).ok);

  // Pro: the planner prompt fits, the verifier's (a very long expected outcome) cannot: the step errors without a verifier call.
  const { llm, calls } = fakeLlm({ planner: [done()], verifier: [reply({ evidence: 'e', verdict: 'pass', reason: 'r' })] });
  const plannerOnly = fitPlannerPrompt({ goal: 'g', observation: screen(0), policy: { appIds: [] } }, []);
  assert.ok(plannerOnly.ok);
  const res = await runFlashStep({
    goal: 'g', expected: 'y'.repeat(200_000), driver: new StepDriver(), llm, signal: new AbortController().signal, maxActions: 2, profile: 'pro',
    context: cap(plannerOnly.tokens + 100),
  });
  assert.equal(res.status, 'error');
  assert.match(res.reason, /verifier prompt is over the context budget/);
  assert.equal(calls.length, 1);
  assert.ok(!calls.some((c) => c.modelId.includes('verifier')));
});

test('estimatePrompt counts the schema on top of the system prompt and message, and the configured image cost', () => {
  const parts = plannerMessage({ goal: 'g', observation: screen(1) });
  const system = plannerSystemPrompt('android');
  const plain = estimateTokens(system, [{ role: 'user', content: parts }]);
  const withSchema = estimatePrompt(system, parts, PlannerDecision);
  assert.ok(withSchema > plain, 'the schema is counted');
  assert.equal(estimatePrompt(system, parts, PlannerDecision, 0), withSchema - IMAGE_TOKENS);
});

const failedVerdict = (reason = 'cannot') => reply({ ...base, decision: { status: 'failed', reason } });
const isGrounder = (c: { modelId: string }) => c.modelId.includes('grounder');

test('repair retry: an invalid first planner reply, and both prompts sent stay within maxPromptTokens', async () => {
  const floor = fitPlannerPrompt({ goal: 'g', observation: screen(0), platform: 'android', policy: { appIds: [] } }, []);
  assert.ok(floor.ok);
  const ctx = cap(floor.tokens + 5);
  // A runaway, truncated reply: echoed whole, it alone would be over the budget.
  const runaway = { text: `{"plan":"${'z'.repeat(8000)}"`, finish: 'length' as const };
  const { llm, calls } = fakeLlm({ planner: [runaway, done()] });
  const res = await runFlashStep({ goal: 'g', driver: new StepDriver(), llm, signal: new AbortController().signal, maxActions: 3, platform: 'android', context: ctx });
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(calls.length, 2);
  for (const [i, call] of calls.entries()) assert.ok(sentTokens(call) <= ctx.maxPromptTokens, `call ${i + 1}: ${sentTokens(call)} > ${ctx.maxPromptTokens}`);
  assert.ok(sentTokens(calls[1]!) > sentTokens(calls[0]!), 'the retry carries the echoed reply and the error');
  assert.match(JSON.stringify(calls[1]!.options.prompt), /z…\(8010 chars\)/);
});

test('estimatePrompt: system prompt and the full JSON instruction at 3.5 characters a token, the message at 2.5', () => {
  const parts = plannerMessage({ goal: 'g', observation: screen(1, 50) });
  const system = plannerSystemPrompt('android');
  const instruction = jsonInstruction(toProviderJsonSchema(PlannerDecision) as never);
  const text = parts.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 0), 0);
  assert.equal(MESSAGE_CHARS_PER_TOKEN, 2.5);
  assert.equal(
    estimatePrompt(system, parts, PlannerDecision, 0),
    Math.ceil((system.length + 2 + instruction.length) / CHARS_PER_TOKEN) + Math.ceil(text / MESSAGE_CHARS_PER_TOKEN),
  );
  // The instruction's wording is counted, not just the schema.
  assert.ok(instruction.length > JSON.stringify(toProviderJsonSchema(PlannerDecision)).length + 50);
});

/** 400 buttons with 190-character labels (rows of the smallest tappable size), and limits that let them through whole. */
const wide = (): Observation => {
  const nodes: UiNode[] = [];
  for (let i = 0; i < 400; i++) nodes.push({ index: i, role: 'android.widget.Button', text: `Button ${i} ${'w'.repeat(180)}`, bounds: { x: 0, y: 400 + MIN_TARGET_SIZE * i, width: 1080, height: MIN_TARGET_SIZE }, enabled: true, children: [] });
  return observation(nodes);
};
const wideLimits = { maxChars: 100_000, maxFieldChars: 200 };

test('grounder: its element list is trimmed to fit, else the step errors with no grounder call', async () => {
  const big = wide();
  const intent = { description: 'Button 7', action: 'tap' as const };
  const full = fitGrounderPrompt({ intent, observation: big, platform: 'android', limits: wideLimits }, { maxPromptTokens: 1_000_000 });
  assert.ok(full.ok && !full.reduced);
  const plannerFloor = fitPlannerPrompt({ goal: 'g', observation: big, platform: 'android', policy: { appIds: [] }, limits: { ...wideLimits, maxElements: MIN_ELEMENTS } }, []);
  assert.ok(plannerFloor.ok);
  const budget = plannerFloor.tokens + 300;
  assert.ok(budget < full.tokens, 'the full grounder prompt does not fit');
  const fit = fitGrounderPrompt({ intent, observation: big, platform: 'android', limits: wideLimits }, cap(budget));
  assert.ok(fit.ok && fit.tokens <= budget);
  assert.ok(fit.reduced?.maxElements !== undefined && fit.reduced.maxElements < 200 && fit.reduced.maxElements >= MIN_ELEMENTS);
  assert.equal(fit.value.limits?.maxElements, fit.reduced.maxElements);
  assert.ok(!fitGrounderPrompt({ intent, observation: big, platform: 'android', limits: wideLimits }, cap(500)).ok);

  // In the loop: the grounder call is fitted (a `context` event for role grounder) and sent within the budget.
  const { llm, calls } = fakeLlm({ planner: [act({ type: 'tap', target: { description: 'Button 7' } }), done()], grounder: [reply({ reason: 'it', result: { status: 'index', index: 7 } })] });
  const events: FlashEvent[] = [];
  const res = await runFlashStep({
    goal: 'g', driver: new StepDriver(() => big), llm, signal: new AbortController().signal, maxActions: 2, platform: 'android', progress: false,
    limits: wideLimits, context: cap(budget), onEvent: (e) => events.push(e),
  });
  assert.equal(res.status, 'passed', res.reason);
  const grounderCalls = calls.filter(isGrounder);
  assert.equal(grounderCalls.length, 1);
  assert.ok(sentTokens(grounderCalls[0]!) <= budget, `${sentTokens(grounderCalls[0]!)} > ${budget}`);
  assert.ok(events.some((e) => e.type === 'context' && e.role === 'grounder' && e.maxElements !== undefined && e.tokens <= budget));

  // A target description too long for any element list: never sent, the step ends as error.
  const huge = { description: `Button ${'q'.repeat(budget * 3)}` };
  const none = fakeLlm({ planner: [act({ type: 'tap', target: huge })], grounder: [reply({ reason: 'it', result: { status: 'not_found' } })] });
  const failed = await runFlashStep({ goal: 'g', driver: new StepDriver(), llm: none.llm, signal: new AbortController().signal, maxActions: 2, platform: 'android', context: cap(budget) });
  assert.equal(failed.status, 'error');
  assert.match(failed.reason, /grounder prompt is over the context budget: about \d+ tokens after trimming elements, budget \d+/);
  assert.equal(none.calls.filter(isGrounder).length, 0);
});

/** `waitForStable` serves `stable` (advancing per action, the last repeating); `observe` serves `live` (the fresh screen pro validation takes). */
class LiveDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  private i = 0;
  constructor(private readonly stable: Observation[], private readonly live: Observation) {}
  async observe(): Promise<Observation> { return this.live; }
  async waitForStable(): Promise<StableObservation> { return { ...this.stable[Math.min(this.i, this.stable.length - 1)]!, stable: true, waitedMs: 0, polls: 1 }; }
  async perform(action: DriverAction): Promise<void> { this.performed.push(action); this.i++; }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

test('pro: validator re-grounding is fitted to the budget like any grounder call', async () => {
  // The planner taps [3] on a small screen; the fresh screen is the wide list without it, so the target is re-grounded there.
  const big = wide();
  const full = fitGrounderPrompt({ intent: { description: 'Button 3 with a fairly long label on page 0', action: 'tap' }, observation: big, platform: 'android', limits: wideLimits }, { maxPromptTokens: 1_000_000 });
  const plannerFloor = fitPlannerPrompt({ goal: 'g', observation: screen(0), previousObservation: screen(0), platform: 'android', policy: { appIds: [] }, limits: wideLimits }, []);
  assert.ok(full.ok && plannerFloor.ok);
  const budget = plannerFloor.tokens + 1000;
  assert.ok(budget < full.tokens);
  const { llm, calls } = fakeLlm({
    planner: [act({ type: 'tap', target: { description: 'Button 3 with a fairly long label on page 0', index: 3 } }), done()],
    grounder: [reply({ reason: 'it', result: { status: 'index', index: 3 } })],
    verifier: [reply({ evidence: 'e', verdict: 'pass', reason: 'r' })],
  });
  const events: FlashEvent[] = [];
  const res = await runFlashStep({
    goal: 'g', driver: new LiveDriver([screen(0), screen(1)], big), llm, signal: new AbortController().signal, maxActions: 2, platform: 'android', profile: 'pro',
    progress: false, limits: wideLimits, context: cap(budget), onEvent: (e) => events.push(e),
  });
  assert.equal(res.status, 'passed', res.reason);
  assert.ok(events.some((e) => e.type === 'validate' && e.outcome === 'missing-regrounded'));
  const grounderCalls = calls.filter(isGrounder);
  assert.equal(grounderCalls.length, 1);
  assert.ok(sentTokens(grounderCalls[0]!) <= budget, `${sentTokens(grounderCalls[0]!)} > ${budget}`);
  assert.ok(events.some((e) => e.type === 'context' && e.role === 'grounder' && e.maxElements !== undefined));
});

test('pro: a target lost on the fresh screen is recorded against the fresh screen, not the one it was planned on', async () => {
  // Turn 1 taps "Milk" (a long description, so its history line is long); the fresh screen, in another app, has no Milk
  // and the re-ground finds nothing. Turn 2 types a long text. Turn 3 must compact turn 1 into the summary, whose
  // app list comes from the screen each entry recorded.
  const milk: UiNode = { index: 4, role: 'android.widget.Button', text: 'Milk', bounds: { x: 0, y: 600, width: 1080, height: 200 }, enabled: true, children: [] };
  const planned: Observation = { ...observation([milk]), screenshot: new Uint8Array([1]) };
  const fresh: Observation = { ...observation([{ ...milk, index: 9, text: 'Bread', bounds: { x: 0, y: 1200, width: 1080, height: 200 } }]), foregroundApp: 'com.example.fresh', screenshot: new Uint8Array([2]) };
  const typedOn: Observation = { ...planned, screenshot: new Uint8Array([3]) };
  const description = `Milk ${'m'.repeat(4000)}`;
  const text = 'y'.repeat(4000);
  const oneLine = fitPlannerPrompt({ goal: 'g', observation: typedOn, previousObservation: fresh, policy: { appIds: [] } }, [{ line: `input_text "${text}" -> done`, outcome: 'ok' }]);
  assert.ok(oneLine.ok);
  const budget = oneLine.tokens + 300;
  const { llm, calls } = fakeLlm({
    planner: [act({ type: 'tap', target: { description, index: 4 } }), act({ type: 'input_text', text }), done()],
    grounder: [reply({ reason: 'gone', result: { status: 'not_found' } })],
    verifier: [reply({ evidence: 'e', verdict: 'pass', reason: 'r' })],
  });
  const res = await runFlashStep({
    goal: 'g', driver: new LiveDriver([planned, typedOn], fresh), llm, signal: new AbortController().signal, maxActions: 3, profile: 'pro',
    progress: false, context: { ...cap(budget), keepRecent: 1 },
  });
  assert.equal(res.status, 'passed', res.reason);
  const third = JSON.stringify(calls.filter((c) => !isGrounder(c) && !c.modelId.includes('verifier'))[2]!.options.prompt);
  assert.match(third, /Earlier \(entries 1-1, details not shown\): 1 action: 0 ok, 1 failed, 0 screen unchanged; 1 distinct screen; apps: com\.example\.fresh\./);
});

test('a planner index inside the trimmed element list is used directly, with no grounder call', async () => {
  const big = screen(1, 400);
  const full = fitPlannerPrompt({ goal: 'g', observation: big, platform: 'android', policy: { appIds: [] } }, [], { maxPromptTokens: 1_000_000 });
  assert.ok(full.ok);
  const budget = full.tokens - 800;
  const fit = fitPlannerPrompt({ goal: 'g', observation: big, platform: 'android', policy: { appIds: [] } }, [], cap(budget));
  assert.ok(fit.ok && fit.reduced?.maxElements !== undefined);
  // No grounder script: a grounder call would fail the step.
  const { llm, calls } = fakeLlm({ planner: [act({ type: 'tap', target: { description: 'Button 3', index: 3 } }), done()] });
  const driver = new StepDriver(() => big);
  const events: FlashEvent[] = [];
  const res = await runFlashStep({ goal: 'g', driver, llm, signal: new AbortController().signal, maxActions: 2, platform: 'android', progress: false, context: cap(budget), onEvent: (e) => events.push(e) });
  assert.equal(res.status, 'passed', res.reason);
  assert.ok(JSON.stringify(calls[0]!.options.prompt).includes('[3] Button'), 'index 3 is in the trimmed list');
  assert.equal(calls.filter(isGrounder).length, 0);
  // [3] is at (0,412) 1080x4 (pixel rows 412-415): the tap is the middle of its visible part, inside it.
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 414 } }]);
  assert.ok(events.some((e) => e.type === 'ground' && e.grounding.kind === 'planner-index'));
});

test('shortenTurn cuts the action and the result to HISTORY_TEXT_MAX_CHARS each and keeps the hint', () => {
  const long = 'y'.repeat(3000);
  const turn: HistoryTurn = { line: `input_text "${long}" -> FAILED: ${'e'.repeat(800)}`, hint: 'the next action must be launch_app of com.example.app', outcome: 'failed' };
  const short = shortenTurn(turn);
  assert.equal(short.line, `input_text "${long.slice(0, HISTORY_TEXT_MAX_CHARS - 12)}…(3013 chars) -> FAILED: ${'e'.repeat(HISTORY_TEXT_MAX_CHARS - 8)}…(808 chars)`);
  assert.equal(short.hint, turn.hint);
  const plain: HistoryTurn = { line: 'back -> done', outcome: 'ok' };
  assert.equal(shortenTurn(plain), plain);
  assert.equal(compactHistory([short], 1).recent[0], `${short.line}; ${turn.hint}`);
});

test('a long history line is scrubbed before it is cut, so no part of a secret straddling the cut leaks', () => {
  const secret = 'S3cr3tT0kenValue1234';
  const scrub = (t: string) => t.split(secret).join('***');
  // The secret starts 490 characters into the result part and runs past the 500-character cut.
  const reason = `${'x'.repeat(490 - 'FAILED: target not found: '.length)}${secret}${'y'.repeat(4000)}`;
  const turn: HistoryTurn = { line: `tap on Login -> FAILED: target not found: ${reason}`, outcome: 'failed' };
  // Cut first, the line would keep the secret's first 10 characters, which the scrub no longer matches.
  const at = turn.line.lastIndexOf(' -> ') + 4;
  assert.equal(turn.line.slice(at + 490, at + HISTORY_TEXT_MAX_CHARS), secret.slice(0, 10));
  const short = shortenTurn(turn, scrub);
  assert.doesNotMatch(short.line, /S3cr3t/);
  assert.match(short.line, /x\*\*\*y+…\(\d+ chars\)$/);
  // Through fitPlannerPrompt and the planner message, with the step's scrub.
  const input = { goal: 'g', observation: screen(1), previousObservation: screen(0), platform: 'android' as const, policy: { appIds: [] }, scrub };
  const turns: HistoryTurn[] = [0, 1, 2].map(() => ({ ...turn }));
  const smallest = fitPlannerPrompt({ ...input, previousObservation: undefined, limits: { maxElements: MIN_ELEMENTS } }, [shortenTurn(turn, scrub)]);
  assert.ok(smallest.ok);
  const fit = fitPlannerPrompt(input, turns, { ...cap(smallest.tokens + 500), keepRecent: 2 });
  assert.ok(fit.ok, fit.ok ? '' : fit.reason);
  assert.equal(fit.reduced?.shortened, 2);
  const text = JSON.stringify(plannerMessage({ ...input, ...fit.value }));
  assert.match(text, /…\(\d+ chars\)/);
  assert.doesNotMatch(text, /S3cr3t/);
});

test('long history lines are cut only as a last resort; the goal is never cut', () => {
  const input = { goal: 'g', observation: screen(1), previousObservation: screen(0), platform: 'android' as const, policy: { appIds: [] } };
  const turns: HistoryTurn[] = [0, 1, 2].map((i) => ({ line: `input_text "${String(i).repeat(6000)}" -> done`, outcome: 'ok' }));
  const smallest = fitPlannerPrompt({ ...input, previousObservation: undefined, limits: { maxElements: MIN_ELEMENTS } }, [turns[2]!]);
  assert.ok(smallest.ok);
  // Room for the last two turns' text cut down, not for one whole.
  const fit = fitPlannerPrompt(input, turns, { ...cap(smallest.tokens - 1500), keepRecent: 2 });
  assert.ok(fit.ok, fit.ok ? '' : fit.reason);
  assert.equal(fit.reduced?.shortened, 2);
  assert.equal(fit.reduced?.droppedScreenshot, true);
  assert.deepEqual(fit.value.history, ['1', '2'].map((d) => `input_text "${d.repeat(HISTORY_TEXT_MAX_CHARS - 12)}…(6013 chars) -> done`));
  // A goal that alone is over the budget is an error, not a cut goal.
  const goal = 'G'.repeat(50_000);
  const over = fitPlannerPrompt({ ...input, goal }, [], cap(10_000));
  assert.ok(!over.ok);
  assert.match(over.reason, /the system prompt and the goal alone are about \d+ tokens \(the goal is never cut\), budget 10000/);
});

test('the planner\'s last plan goes before the element list is trimmed; its notes are cut in steps, then left out, only after everything else', () => {
  const input = { goal: 'g', observation: screen(1, 30), previousObservation: screen(0, 30), platform: 'android' as const, policy: { appIds: [] }, lastPlan: 'P'.repeat(2_000), notes: 'x'.repeat(4_000) };
  const tokensOf = (extra: Partial<typeof input>) => {
    const fit = fitPlannerPrompt({ ...input, ...extra }, [], { maxPromptTokens: 1_000_000 });
    assert.ok(fit.ok);
    return fit.tokens;
  };
  const whole = fitPlannerPrompt(input, []);
  assert.ok(whole.ok);
  assert.equal(whole.reduced, undefined);
  assert.equal(whole.value.notes, input.notes);
  assert.equal(whole.value.lastPlan, input.lastPlan);
  // Room for everything but the plan: the plan goes, the notes and the element list stay whole.
  const noPlan = fitPlannerPrompt(input, [], cap(tokensOf({ lastPlan: undefined })));
  assert.ok(noPlan.ok, noPlan.ok ? '' : noPlan.reason);
  assert.deepEqual({ ...noPlan.reduced, tokens: 0, budget: 0 }, { tokens: 0, budget: 0, summarised: 0, kept: 0, droppedPlan: true });
  assert.equal(noPlan.value.notes, input.notes);
  assert.equal(noPlan.value.limits, undefined);
  assert.ok(noPlan.value.previousObservation);
  // The leanest prompt without the plan and notes, then room for 1,000 characters of notes but not 2,000.
  const lean = { lastPlan: undefined, notes: undefined, previousObservation: undefined, limits: { maxElements: MIN_ELEMENTS, maxChars: 1500 } };
  const floor = tokensOf(lean);
  const cut = fitPlannerPrompt(input, [], cap(tokensOf({ ...lean, notes: 'x'.repeat(1_000) }) + 20));
  assert.ok(cut.ok, cut.ok ? '' : cut.reason);
  assert.equal(cut.reduced?.notesCutTo, 1_000);
  assert.equal(cut.reduced?.droppedPlan, true);
  assert.equal(cut.reduced?.droppedScreenshot, true);
  assert.equal(cut.value.notes, `${'x'.repeat(1_000)}…(4000 chars)`);
  assert.equal(cut.value.lastPlan, undefined);
  // A prompt that fits without the planner's memory still fits: the notes are left out.
  const none = fitPlannerPrompt(input, [], cap(floor));
  assert.ok(none.ok, none.ok ? '' : none.reason);
  assert.equal(none.reduced?.droppedNotes, true);
  assert.equal(none.value.notes, undefined);
  assert.equal(none.value.lastPlan, undefined);
  const small = fitPlannerPrompt({ ...input, lastPlan: '[✓ a] [→ b]', notes: 'total 42' }, [], cap(floor));
  assert.ok(small.ok, small.ok ? '' : small.reason);
  const over = fitPlannerPrompt(input, [], cap(floor - 1));
  assert.ok(!over.ok);
  assert.match(over.reason, /after compacting history, leaving out the planner's plan, trimming elements, dropping the previous screenshot, cutting long history lines and leaving out the planner's notes, budget/);
  const planOnly = fitPlannerPrompt({ ...input, notes: undefined }, [], cap(floor - 1));
  assert.ok(!planOnly.ok);
  assert.match(planOnly.reason, /after compacting history, leaving out the planner's plan, trimming elements, dropping the previous screenshot and cutting long history lines, budget/);
  const notesOnly = fitPlannerPrompt({ ...input, lastPlan: undefined }, [], cap(floor - 1));
  assert.ok(!notesOnly.ok);
  assert.match(notesOnly.reason, /after compacting history, trimming elements, dropping the previous screenshot, cutting long history lines and leaving out the planner's notes, budget/);
  const neither = fitPlannerPrompt({ ...input, lastPlan: undefined, notes: undefined }, [], cap(floor - 1));
  assert.ok(!neither.ok);
  assert.match(neither.reason, /after compacting history, trimming elements, dropping the previous screenshot and cutting long history lines, budget/);
  assert.doesNotMatch(neither.reason, /planner's/);
});

test('earlier steps go after the history lines are cut and before this step\'s notes; what they kept goes last of all', () => {
  const input = {
    goal: 'g', observation: screen(1, 30), platform: 'android' as const, policy: { appIds: [] }, notes: 'x'.repeat(1_500),
    earlier: { steps: [{ number: 1, text: 's'.repeat(190) }], kept: [{ number: 1, text: 'n'.repeat(1_500) }] },
  };
  const tokensOf = (extra: object) => {
    const fit = fitPlannerPrompt({ ...input, limits: { maxElements: MIN_ELEMENTS, maxChars: 1500 }, ...extra }, [], { maxPromptTokens: 1_000_000 });
    assert.ok(fit.ok);
    return fit.tokens;
  };
  const whole = fitPlannerPrompt(input, []);
  assert.ok(whole.ok);
  assert.equal(whole.reduced, undefined);
  assert.deepEqual(whole.value.earlier, input.earlier);
  const noSteps = fitPlannerPrompt(input, [], cap(tokensOf({ earlier: { steps: [], kept: input.earlier.kept } })));
  assert.ok(noSteps.ok, noSteps.ok ? '' : noSteps.reason);
  assert.equal(noSteps.reduced?.droppedEarlierSteps, true);
  assert.equal(noSteps.reduced?.droppedNotes, undefined);
  assert.deepEqual(noSteps.value.earlier, { steps: [], kept: input.earlier.kept });
  // This step's notes are cut and left out before what earlier steps kept is touched.
  const ownGone = fitPlannerPrompt(input, [], cap(tokensOf({ notes: undefined, earlier: { steps: [], kept: input.earlier.kept } })));
  assert.ok(ownGone.ok, ownGone.ok ? '' : ownGone.reason);
  assert.equal(ownGone.reduced?.droppedNotes, true);
  assert.equal(ownGone.reduced?.droppedEarlierKept, undefined);
  assert.equal(ownGone.value.earlier?.kept[0]!.text, input.earlier.kept[0]!.text);
  const nothing = fitPlannerPrompt(input, [], cap(tokensOf({ notes: undefined, earlier: undefined })));
  assert.ok(nothing.ok, nothing.ok ? '' : nothing.reason);
  assert.equal(nothing.reduced?.droppedEarlierKept, true);
  assert.equal(nothing.value.earlier, undefined);
  // The verifier drops them in the same order, and its value replaces the input's.
  const verifierInput = { goal: 'g', observation: screen(1, 30), platform: 'android' as const, earlier: input.earlier };
  const fitted = fitVerifierPrompt(verifierInput, { maxPromptTokens: 1_000_000 });
  assert.ok(fitted.ok);
  assert.deepEqual(fitted.value.earlier, input.earlier);
  const bare = fitVerifierPrompt({ ...verifierInput, earlier: undefined, limits: { maxElements: MIN_ELEMENTS, maxChars: 1500 } }, { maxPromptTokens: 1_000_000 });
  assert.ok(bare.ok);
  const tight = fitVerifierPrompt(verifierInput, cap(bare.tokens));
  assert.ok(tight.ok, tight.ok ? '' : tight.reason);
  assert.equal(tight.reduced?.droppedEarlierSteps, true);
  assert.equal(tight.reduced?.droppedEarlierKept, true);
  assert.deepEqual(tight.value.earlier, { steps: [], kept: [] });
});

test('stuck and outside-app hints survive compaction and line cutting in the loop', async () => {
  // Room for one turn's prompt without the previous screenshot and a few hundred tokens of history.
  // Every action fails with a 3000-character driver error (about 1200 tokens), so each line's result part (the text after
  // ` -> `) is cut: a hint inlined in the line would be cut with it. Kept apart (HistoryTurn.hint), it survives.
  const floor = fitPlannerPrompt({ goal: 'g', observation: screen(0), platform: 'android', policy: { appIds: ['com.example.app'] } }, []);
  assert.ok(floor.ok);
  const budget = floor.tokens + 600;
  const driverError = `device rejected the input: ${'e'.repeat(3000)}`;
  const typing = (i: number) => act({ type: 'input_text', text: `${i}` });
  const lastText = (calls: Recorded[]) => {
    const prompt = calls.at(-1)!.options.prompt as { role: string; content: string | { type: string; text?: string }[] }[];
    return prompt.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join(''))).join('\n');
  };
  {
    // The screen never changes: the guard trips after 4 actions and the planner's next turn must give a verdict.
    const { llm, calls } = fakeLlm({ planner: [typing(1), typing(2), typing(3), typing(4), failedVerdict('stuck')] });
    const events: FlashEvent[] = [];
    const res = await runFlashStep({
      goal: 'g', driver: new StepDriver(() => screen(0), driverError), llm, signal: new AbortController().signal, maxActions: 10, platform: 'android',
      context: { ...cap(budget), keepRecent: 1 }, onEvent: (e) => events.push(e),
    });
    assert.equal(res.status, 'failed', res.reason);
    assert.ok(events.some((e) => e.type === 'stuck'));
    const last = lastText(calls);
    assert.match(last, /Earlier \(entries 1-\d+, details not shown\)/);
    assert.match(last, /FAILED: device rejected the input: e+…\(\d+ chars\)/, 'the long driver error was cut');
    assert.match(last, /no more actions are allowed: answer done or failed/);
    assert.ok(events.some((e) => e.type === 'context' && e.shortened !== undefined));
    for (const call of calls) assert.ok(sentTokens(call) <= budget);
  }
  {
    // The third action lands in the browser: the planner is told only launch_app may follow.
    const browser: Observation = { ...screen(9), foregroundApp: 'com.android.chrome' };
    const { llm, calls } = fakeLlm({ planner: [typing(1), typing(2), typing(3), failedVerdict('left the app')] });
    const events: FlashEvent[] = [];
    const res = await runFlashStep({
      goal: 'g', appIds: ['com.example.app'], driver: new StepDriver((i) => (i >= 3 ? browser : screen(i)), driverError), llm, signal: new AbortController().signal,
      maxActions: 10, platform: 'android', context: { ...cap(budget), keepRecent: 1 }, onEvent: (e) => events.push(e),
    });
    assert.equal(res.status, 'failed', res.reason);
    const last = lastText(calls);
    assert.match(last, /Earlier \(entries 1-\d+, details not shown\)/);
    assert.match(last, /FAILED: device rejected the input: e+…\(\d+ chars\)/, 'the long driver error was cut');
    assert.match(last, /the next action must be launch_app of com\.example\.app/);
    assert.ok(events.some((e) => e.type === 'context' && e.shortened !== undefined));
    for (const call of calls) assert.ok(sentTokens(call) <= budget);
  }
});

test('checkContextOptions rejects a bad maxPromptTokens, keepRecent or imageTokens', () => {
  for (const bad of [0, -1, 1.5, Number.NaN, REPAIR_RESERVE]) assert.throws(() => checkContextOptions({ maxPromptTokens: bad }), RangeError, `maxPromptTokens ${bad}`);
  for (const bad of [-1, 0.5, Number.POSITIVE_INFINITY]) assert.throws(() => checkContextOptions({ imageTokens: bad }), RangeError, `imageTokens ${bad}`);
  assert.throws(() => checkContextOptions({ keepRecent: 0 }), RangeError);
  checkContextOptions(undefined);
  checkContextOptions({ maxPromptTokens: REPAIR_RESERVE + 1, imageTokens: 0, keepRecent: 1 });
});

test('screenshots of pixel-only wait screens are the first the verifier prompt drops', () => {
  // Enough elements that trimming the lists alone would also make room.
  const alone = { goal: 'g', observation: screen(1, 150), before: screen(0), finished: screen(2), platform: 'android' as const };
  const all = fitVerifierPrompt({ ...alone, drawn: [screen(3)] });
  assert.ok(all.ok && !all.reduced);
  const without = fitVerifierPrompt({ ...alone, drawn: [screen(3)] }, cap(all.tokens - 500));
  assert.ok(without.ok && without.reduced?.droppedScreenshot);
  assert.deepEqual(without.value.drawn, []);
  assert.notEqual(without.value.finishedScreenshot, false, 'the screen the action ended on keeps its screenshot');
  assert.equal(without.value.limits?.maxElements, undefined, 'the element lists are not trimmed for them');
});

/** The screenshot ids of a message's images, as `screen` numbers them. */
const shotIds = (parts: readonly unknown[]): number[] => (parts as { type: string; image?: Uint8Array }[])
  .flatMap((p) => (p.type === 'image' ? [p.image![4]! + 256 * p.image![5]!] : []));

/** `screen(1)`'s elements with the screenshot `shot`: a screen that differs only in what is drawn. */
const drawnOn = (shot: number): Observation => ({ ...screen(1), screenshot: screen(shot).screenshot });

test('over the budget a check loses the compared screenshots, not those of its end and newest wait screens', () => {
  // The tap changed no element: the end screen differs from the one before only in what is drawn.
  const before = screen(1);
  const after = drawnOn(2);
  const input = { goal: 'g', observation: screen(3, 150), platform: 'android' as const, observeOnly: true, ended: { before, after, waits: [screen(4), screen(5)], drawn: [after, drawnOn(6)] } };
  const all = fitPlannerPrompt(input, []);
  assert.ok(all.ok && !all.reduced);
  assert.deepEqual(shotIds(plannerMessage(input)), [2, 5, 1, 6, 3]);
  const without = fitPlannerPrompt(input, [], cap(all.tokens - 500));
  assert.ok(without.ok && without.reduced?.droppedScreenshot);
  assert.deepEqual(shotIds(plannerMessage({ ...input, ...without.value })), [2, 5, 3]);
  assert.equal(without.value.limits?.maxElements, undefined, 'the element lists are not trimmed for them');
});

test('over the budget a verifier keeps the screenshot of an end screen shown only for its pixels', () => {
  const after = drawnOn(2);
  const input = { goal: 'g', observation: screen(3, 150), before: screen(1), waits: [screen(4)], drawn: [after, drawnOn(6)], drawnEnd: after, platform: 'android' as const };
  const all = fitVerifierPrompt(input);
  assert.ok(all.ok && !all.reduced);
  assert.deepEqual(shotIds(verifierMessage(input)), [1, 4, 2, 6, 3]);
  const without = fitVerifierPrompt(input, cap(all.tokens - 500));
  assert.ok(without.ok && without.reduced?.droppedScreenshot);
  assert.deepEqual(shotIds(verifierMessage({ ...input, ...without.value })), [4, 2, 3]);
});

/** The screenshots sent at each budget from `from` down, without repeats, until nothing fits. */
function shotsByBudget(from: number, at: (budget: number) => readonly unknown[] | undefined): string[] {
  const seen = new Set<string>();
  for (let budget = from; budget > 0; budget -= 200) {
    const parts = at(budget);
    if (!parts) break;
    seen.add(shotIds(parts).join());
  }
  return [...seen];
}

test('over the budget the screenshots go in the order compared, after the first wait, newest wait, end screen', () => {
  const after = drawnOn(2);
  const verifier = { goal: 'g', observation: screen(3, 150), before: screen(1), waits: [screen(4)], drawn: [after, drawnOn(6)], drawnEnd: after, platform: 'android' as const };
  const judged = fitVerifierPrompt(verifier);
  assert.ok(judged.ok);
  assert.deepEqual(shotsByBudget(judged.tokens, (budget) => {
    const fit = fitVerifierPrompt(verifier, cap(budget));
    return fit.ok ? verifierMessage({ ...verifier, ...fit.value }) : undefined;
  }), ['1,4,2,6,3', '4,2,3', '2,3', '3']);

  // A check after a step that only waited: `first` is the screen after its own first wait.
  const ended = { before: screen(1), after: screen(7), first: screen(8), waits: [screen(4)], waited: true };
  const planner = { goal: 'g', observation: screen(3, 150), observeOnly: true, ended, platform: 'android' as const };
  const planned = fitPlannerPrompt(planner, []);
  assert.ok(planned.ok);
  assert.deepEqual(shotsByBudget(planned.tokens, (budget) => {
    const fit = fitPlannerPrompt(planner, [], cap(budget));
    return fit.ok ? plannerMessage({ ...planner, ...fit.value }) : undefined;
  }), ['7,4,8,3', '7,4,3', '3']);

  const checked = { goal: 'g', observation: screen(3, 150), before: screen(1), finished: screen(7), first: screen(8), waits: [screen(4)], platform: 'android' as const };
  const full = fitVerifierPrompt(checked);
  assert.ok(full.ok);
  assert.deepEqual(shotsByBudget(full.tokens, (budget) => {
    const fit = fitVerifierPrompt(checked, cap(budget));
    return fit.ok ? verifierMessage({ ...checked, ...fit.value }) : undefined;
  }), ['7,4,8,3', '7,4,3', '7,3', '3']);
});

test('a check does not take the first-wait screen of an earlier look for its own', async () => {
  const { llm, calls } = fakeLlm({ planner: [done()] });
  const ended = { before: screen(7), after: screen(8), first: screen(9), changed: true, waited: true };
  const res = await runFlashStep({ goal: 'g', driver: new StepDriver(), llm, signal: new AbortController().signal, maxActions: 5, platform: 'android', observeOnly: true, ended });
  assert.equal(res.status, 'passed', res.reason);
  assert.doesNotMatch(JSON.stringify(calls[0]!.options.prompt), /this check's first wait/);
});

test('a verifier prompt that only drops the first-wait screenshot says so', () => {
  const input = { goal: 'g', observation: screen(3, 150), before: screen(1), first: screen(8), platform: 'android' as const, limits: { maxElements: MIN_ELEMENTS } };
  const all = fitVerifierPrompt(input);
  assert.ok(all.ok && !all.reduced);
  const without = fitVerifierPrompt(input, cap(all.tokens - 500));
  assert.ok(without.ok);
  assert.equal(without.value.firstScreenshot, false);
  assert.equal(without.reduced?.droppedScreenshot, true);
});

test('an end screen that lists what the screen before does is not listed twice', () => {
  const words = (parts: readonly unknown[]): string => (parts as { type: string; text?: string }[]).map((p) => p.text ?? '').join('\n');
  const times = (text: string, part: string): number => text.split(part).length - 1;
  const after = drawnOn(2);
  const ended = { before: screen(1), after, drawn: [after], waited: true };
  for (const endedScreenshot of [true, false]) {
    const parts = plannerMessage({ goal: 'g', observation: screen(3), observeOnly: true, ended, endedScreenshot });
    assert.equal(times(words(parts), '"Page 1"'), 1);
    assert.match(words(parts), /Screen after the first wait:\n\(the same element list as the screen before the first wait\)/);
    assert.equal(shotIds(parts).includes(2), endedScreenshot, 'the screenshot of the first wait stays');
    const judged = verifierMessage({ goal: 'g', observation: screen(3), before: screen(1), finished: after, finishedScreenshot: endedScreenshot });
    assert.equal(times(words(judged), '"Page 1"'), 1);
    assert.match(words(judged), /Screen when the agent finished.*:\n\(the same element list as the screen before the last action\)/);
    assert.equal(shotIds(judged).includes(2), endedScreenshot);
  }
  // A screen that lists something else is still listed whole.
  const other = { ...ended, after: screen(4), drawn: [] };
  assert.match(words(plannerMessage({ goal: 'g', observation: screen(3), observeOnly: true, ended: other })), /"Page 4"/);
  assert.match(words(verifierMessage({ goal: 'g', observation: screen(3), before: screen(1), finished: screen(4) })), /"Page 4"/);
});

test('the first-wait list is left out only when the prompt already holds it', () => {
  const words = (parts: readonly unknown[]): string => (parts as { type: string; text?: string }[]).map((p) => p.text ?? '').join('\n');
  const times = (text: string, part: string): number => text.split(part).length - 1;
  /** Screen 9's elements, drawn differently. */
  const first = { ...screen(9), screenshot: screen(8).screenshot };
  const ended = { before: screen(1), after: screen(2), first, waited: true };
  const sent = (input: Parameters<typeof plannerMessage>[0]): string => words(plannerMessage({ ...input, observeOnly: true }));
  // The current screen's list holds its interactive elements only: its title is in no list but this one.
  for (const firstScreenshot of [true, false]) assert.equal(times(sent({ goal: 'g', observation: screen(9), ended, firstScreenshot }), '"Page 9"'), 1);
  // Listed whole elsewhere in the prompt: as a screen seen while waiting, or as a current screen of buttons only.
  assert.equal(times(sent({ goal: 'g', observation: screen(3), ended: { ...ended, waits: [screen(9)] } }), '"Page 9"'), 1);
  const buttons = (of: Observation): Observation => ({ ...of, hierarchy: of.hierarchy.slice(1) });
  assert.equal(times(sent({ goal: 'g', observation: buttons(screen(9)), ended: { ...ended, first: buttons(first) } }), 'Button 1 with a fairly long label on page 9'), 1);
});

test('an end screen drawn as the current screen is does not send that image twice', () => {
  const words = (parts: readonly unknown[]): string => (parts as { type: string; text?: string }[]).map((p) => p.text ?? '').join('\n');
  const ended = { before: screen(1), after: screen(2), drawn: [], waited: true };
  for (const endedScreenshot of [true, false]) {
    const parts = plannerMessage({ goal: 'g', observation: screen(2), observeOnly: true, ended, endedScreenshot });
    assert.deepEqual(shotIds(parts), [2]);
    assert.match(words(parts), /The screenshot after the first wait is the current screenshot\./);
  }
  // Drawn differently, it is sent.
  assert.deepEqual(shotIds(plannerMessage({ goal: 'g', observation: screen(3), observeOnly: true, ended })), [2, 3]);
});

test('no screenshot is reported dropped when the end screen is the current one', () => {
  const alone = { goal: 'g', observation: screen(1), observeOnly: true, platform: 'android' as const };
  const floor = fitPlannerPrompt(alone, []);
  assert.ok(floor.ok);
  const none = fitPlannerPrompt({ ...alone, ended: { before: screen(2), after: screen(1) } }, [], cap(floor.tokens + 50));
  assert.ok(none.ok && none.reduced);
  assert.equal(none.reduced.droppedScreenshot, undefined);
});

test('the list of a screen still on display takes only room that is left', () => {
  // Lines of text that are no control: the planner's list of the current screen holds none of them.
  const texts = Array.from({ length: MIN_ELEMENTS }, (_, i): UiNode => ({ index: i, role: 'android.widget.TextView', text: `Line ${i}: ${'long text '.repeat(7)}`, bounds: { x: 0, y: 100 + 90 * i, width: 1080, height: 80 }, enabled: true, children: [] }));
  const input = { goal: 'g', observeOnly: true, observation: { ...screen(1, 0), hierarchy: texts }, previousObservation: screen(2) };
  const without = fitPlannerPrompt(input, []);
  assert.ok(without.ok);
  const whole = fitPlannerPrompt({ ...input, stayed: true }, []);
  assert.ok(whole.ok);
  assert.equal(whole.value.stayed, true);
  assert.ok(whole.tokens > without.tokens);
  // With room for no more than before, the prompt is as before: nothing is dropped or trimmed for the list.
  const tight = fitPlannerPrompt({ ...input, stayed: true }, [], { maxPromptTokens: without.tokens + REPAIR_RESERVE });
  assert.deepEqual(tight, without);
});
