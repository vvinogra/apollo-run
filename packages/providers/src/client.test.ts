import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APICallError } from 'ai';
import { z } from 'zod';
import { LlmClient, repairTurn, REPAIR_MAX_CHARS, REPAIR_REPLY_MAX_CHARS, REPAIR_ERROR_MAX_CHARS } from './client.js';
import { CostMeter } from './budget.js';
import { BudgetExceeded, LlmAbortedError, LlmProviderError, LlmTimeoutError, StructuredOutputError } from './errors.js';
import { fakeFactory, promptText } from './test-support/fake.js';
import { getEventListeners } from 'node:events';
import { ConfigError } from './errors.js';

const noSleep = { sleep: async (): Promise<void> => {}, random: () => 0.5 };
const signal = (): AbortSignal => new AbortController().signal;
const Action = z.object({ act: z.enum(['tap', 'type']), x: z.number(), y: z.number() });

function apiError(status: number): APICallError {
  return new APICallError({ message: `HTTP ${status}`, url: 'https://x', requestBodyValues: {}, statusCode: status, isRetryable: status >= 500 || status === 429 });
}

test('cheap grounder: grounder calls use the small model and planner calls do not', async () => {
  const fake = fakeFactory({
    'anthropic/claude-opus-5-5': [{ text: 'plan' }],
    'google/gemini-2.5-flash': [{ text: 'ground' }],
  });
  const client = new LlmClient({
    config: { default: 'anthropic/claude-opus-5-5', roles: { grounder: { model: 'google/gemini-2.5-flash', reasoningEffort: 'low' } } },
    env: {},
    modelFactory: fake.factory,
  });
  const g = await client.generateText({ role: 'grounder', messages: [{ role: 'user', content: 'where?' }], signal: signal() });
  const p = await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'what next?' }], signal: signal() });
  assert.equal(g.modelId, 'google/gemini-2.5-flash');
  assert.equal(g.text, 'ground');
  assert.equal(p.modelId, 'anthropic/claude-opus-5-5');
  assert.deepEqual(fake.calls.map((c) => c.modelId), ['google/gemini-2.5-flash', 'anthropic/claude-opus-5-5']);
  assert.equal(client.model('grounder').reasoningEffort, 'low');
  assert.equal(client.model('planner').reasoningEffort, undefined);
});

test('reasoning effort, max tokens and temperature reach the model', async () => {
  const fake = fakeFactory({ 'openai/gpt-5': [{ text: 'ok' }] });
  const client = new LlmClient({
    config: { roles: { planner: { model: 'openai/gpt-5', reasoningEffort: 'high', maxOutputTokens: 777, temperature: 0 } } },
    env: {},
    modelFactory: fake.factory,
  });
  await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal() });
  const o = fake.calls[0]!.options;
  assert.equal(o.maxOutputTokens, 777);
  assert.equal(o.temperature, 0);
  assert.equal(o.reasoning, 'high');
});

test('hung provider: the call fails after the timeout (and one more try) even if the provider ignores the signal', async () => {
  const fake = fakeFactory({ 'anthropic/m': ['hang-ignoring-signal', 'hang-ignoring-signal'] });
  const client = new LlmClient({ config: { default: 'anthropic/m', timeoutMs: 50 }, env: {}, modelFactory: fake.factory, runtime: noSleep });
  const t0 = Date.now();
  await assert.rejects(
    client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal() }),
    (e: unknown) => e instanceof LlmTimeoutError && e.code === 'timeout' && e.timeoutMs === 50,
  );
  assert.ok(Date.now() - t0 < 2000);
  // The signal handed to the provider was aborted so the HTTP request is torn down.
  assert.equal(fake.calls[0]!.options.abortSignal?.aborted, true);
  assert.equal(fake.calls.length, 2, 'a timed-out call gets one more try');
  assert.equal(fake.calls[1]!.options.abortSignal?.aborted, true);
});

test('a timeout is retried once with a fresh timeout; a reply on the second try is returned', async () => {
  const fake = fakeFactory({ 'anthropic/m': ['hang', { text: 'ok', inputTokens: 5, outputTokens: 1 }] });
  const meter = new CostMeter();
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, meter, modelFactory: fake.factory, runtime: noSleep });
  const r = await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal(), timeoutMs: 30, testId: 't' });
  assert.equal(r.text, 'ok');
  assert.deepEqual(meter.calls('t').map((c) => c.outcome ?? 'ok'), ['timeout', 'ok']);
});

test('only one timeout retry, whatever maxAttempts says: each try can take the full timeout', async () => {
  const fake = fakeFactory({ 'anthropic/m': ['hang', 'hang', { text: 'never asked' }] });
  const client = new LlmClient({ config: { default: 'anthropic/m', retry: { maxAttempts: 5 } }, env: {}, modelFactory: fake.factory, runtime: noSleep });
  await assert.rejects(client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal(), timeoutMs: 20 }), LlmTimeoutError);
  assert.equal(fake.calls.length, 2);
});

test('no timeout retry with maxAttempts 1', async () => {
  const fake = fakeFactory({ 'anthropic/m': ['hang'] });
  const client = new LlmClient({ config: { default: 'anthropic/m', retry: { maxAttempts: 1 } }, env: {}, modelFactory: fake.factory, runtime: noSleep });
  await assert.rejects(client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal(), timeoutMs: 20 }), LlmTimeoutError);
  assert.equal(fake.calls.length, 1);
});

test('an empty reply is asked again (and paid for); the repair retry is kept for real mistakes', async () => {
  const fake = fakeFactory({ 'anthropic/m': [{ text: '', inputTokens: 7, outputTokens: 0 }, { text: '{"act":"tap","x":1,"y":2}', inputTokens: 7, outputTokens: 4 }] });
  const meter = new CostMeter();
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, meter, modelFactory: fake.factory, runtime: noSleep });
  const r = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal(), testId: 't' });
  assert.deepEqual(r.value, { act: 'tap', x: 1, y: 2 });
  assert.equal(r.attempts, 1, 'no repair turn');
  assert.equal(fake.calls[1]!.options.prompt.length, fake.calls[0]!.options.prompt.length, 'the same request again');
  assert.equal(meter.calls('t').length, 2);
  assert.equal(r.usage.inputTokens, 14, 'both tries are charged');
});

test('generateText: a failure after a paid empty reply still reports that usage', async () => {
  const fake = fakeFactory({ 'anthropic/m': [{ text: '', inputTokens: 7, outputTokens: 0 }, 'hang', 'hang'] });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory, runtime: noSleep });
  const err = await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal(), timeoutMs: 20 }).catch((e: unknown) => e);
  assert.ok(err instanceof LlmTimeoutError);
  assert.equal(err.usage?.inputTokens, 7);
});

test('a reply cut off at the token limit is not retried as empty', async () => {
  const fake = fakeFactory({ 'anthropic/m': [{ text: '', finish: 'length' }, { text: '{"act":"tap","x":1,"y":2}' }] });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory, runtime: noSleep });
  const r = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.equal(r.attempts, 2, 'went through the repair turn, which tells the model it was cut off');
});

test('per-call timeout override and role timeout', async () => {
  const fake = fakeFactory({ 'anthropic/m': ['hang', 'hang'] });
  const client = new LlmClient({ config: { default: 'anthropic/m', roles: { verifier: { timeoutMs: 10_000 } } }, env: {}, modelFactory: fake.factory });
  assert.equal(client.model('verifier').timeoutMs, 10_000);
  await assert.rejects(
    client.generateText({ role: 'verifier', messages: [{ role: 'user', content: 'x' }], signal: signal(), timeoutMs: 20 }),
    LlmTimeoutError,
  );
});

test('abort propagates: caller abort cancels the provider request and reports aborted', async () => {
  const fake = fakeFactory({ 'anthropic/m': ['hang'] });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const ac = new AbortController();
  const p = client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: ac.signal });
  setTimeout(() => ac.abort(new Error('test cancelled')), 10);
  await assert.rejects(p, (e: unknown) => e instanceof LlmAbortedError && e.code === 'aborted');
  assert.equal(fake.calls[0]!.options.abortSignal?.aborted, true);
});

test('already-aborted signal: no request is made', async () => {
  const fake = fakeFactory({ 'anthropic/m': [{ text: 'x' }] });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: ac.signal }), LlmAbortedError);
  assert.equal(fake.calls.length, 0);
});

test('abort during backoff stops retrying', async () => {
  const fake = fakeFactory({ 'anthropic/m': [apiError(503), { text: 'never' }] });
  const ac = new AbortController();
  const client = new LlmClient({
    config: { default: 'anthropic/m', retry: { maxAttempts: 3, baseDelayMs: 10_000, maxDelayMs: 10_000 } },
    env: {},
    modelFactory: fake.factory,
    runtime: { random: () => 1 },
  });
  const p = client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(p, LlmAbortedError);
  assert.equal(fake.calls.length, 1);
});

test('transient errors (429, 5xx, network) are retried with backoff, then succeed', async () => {
  const network = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
  const fake = fakeFactory({ 'anthropic/m': [apiError(429), apiError(502), network, { text: 'ok' }] });
  const delays: number[] = [];
  const client = new LlmClient({
    config: { default: 'anthropic/m', retry: { maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 1000 } },
    env: {},
    modelFactory: fake.factory,
    runtime: { sleep: async (ms) => { delays.push(ms); }, random: () => 0.5 },
  });
  const r = await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.equal(r.text, 'ok');
  assert.equal(fake.calls.length, 4);
  assert.deepEqual(delays, [50, 100, 200]);
  assert.equal(r.calls.length, 1, 'only the successful request is billed');
});

test('transient errors stop at maxAttempts', async () => {
  const fake = fakeFactory({ 'anthropic/m': [apiError(500), apiError(500), apiError(500)] });
  const client = new LlmClient({ config: { default: 'anthropic/m', retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } }, env: {}, modelFactory: fake.factory, runtime: noSleep });
  await assert.rejects(
    client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal() }),
    (e: unknown) => e instanceof LlmProviderError && e.attempts === 2 && e.statusCode === 500 && e.transient,
  );
  assert.equal(fake.calls.length, 2);
});

test('permanent errors (400, 401) are not retried', async () => {
  const fake = fakeFactory({ 'anthropic/m': [apiError(400), { text: 'never' }] });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory, runtime: noSleep });
  await assert.rejects(
    client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal() }),
    (e: unknown) => e instanceof LlmProviderError && e.attempts === 1 && !e.transient,
  );
  assert.equal(fake.calls.length, 1);
});

test('cost accounting: every call is priced and charged per role, step and test', async () => {
  const fake = fakeFactory({
    'anthropic/claude-sonnet-5-5': [{ text: 'a', inputTokens: 1_000_000, outputTokens: 100_000, cacheRead: 500_000 }],
    'google/gemini-2.5-flash': [{ text: 'b', inputTokens: 2_000, outputTokens: 1_000 }],
  });
  const meter = new CostMeter();
  const client = new LlmClient({
    config: { default: 'anthropic/claude-sonnet-5-5', roles: { grounder: { model: 'google/gemini-2.5-flash' } } },
    env: {},
    meter,
    modelFactory: fake.factory,
  });
  const r1 = await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal(), testId: 't1', step: '1' });
  await client.generateText({ role: 'grounder', messages: [{ role: 'user', content: 'x' }], signal: signal(), testId: 't1', step: '1' });
  // sonnet 5.5: 500k plain * $2 + 500k cached * $0.10 + 100k out * $10 = 1 + 0.05 + 1 = 2.05
  assert.ok(Math.abs(r1.usage.costUsd - 2.05) < 1e-9);
  assert.equal(r1.usage.cachedInputTokens, 500_000);
  const s = meter.summary('t1');
  assert.equal(s.calls, 2);
  assert.ok(Math.abs(s.byRole.grounder!.costUsd - (2000 * 0.3 + 1000 * 2.5) / 1e6) < 1e-12);
  assert.equal(s.byStep['1']!.inputTokens, 1_002_000);
  assert.equal(client.total().outputTokens, 101_000);
  assert.equal(meter.calls()[0]!.priceSource, 'builtin');
});

test('price override from config wins over the built-in table', async () => {
  const fake = fakeFactory({ 'openai/gpt-5': [{ text: 'a', inputTokens: 1_000_000, outputTokens: 0 }] });
  const client = new LlmClient({ config: { default: 'openai/gpt-5', pricing: { 'openai/gpt-5': { input: 7, output: 7 } } }, env: {}, modelFactory: fake.factory });
  const r = await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.equal(r.usage.costUsd, 7);
});

test('budget: a call that crosses the test limit returns its paid reply flagged, and the next call is refused before spending', async () => {
  const fake = fakeFactory({ 'openai/gpt-5': [{ text: 'a', inputTokens: 1_000_000, outputTokens: 0 }, { text: 'b' }] });
  const meter = new CostMeter({ perTest: { usd: 1 } });
  const client = new LlmClient({ config: { default: 'openai/gpt-5' }, env: {}, meter, modelFactory: fake.factory });
  const r = await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal(), testId: 't' });
  assert.equal(r.text, 'a', 'the paid reply is not thrown away');
  assert.ok(r.budgetExceeded instanceof BudgetExceeded && r.budgetExceeded.scope === 'test' && r.budgetExceeded.code === 'budget');
  assert.equal(meter.total('t').costUsd, 1.25, 'the spend is still recorded');
  await assert.rejects(client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal(), testId: 't' }), BudgetExceeded);
  assert.equal(fake.calls.length, 1);
});

test('structured output: valid JSON parses on the first attempt', async () => {
  const fake = fakeFactory({ 'anthropic/m': [{ text: '{"act":"tap","x":1,"y":2}' }] });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const r = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.deepEqual(r.value, { act: 'tap', x: 1, y: 2 });
  assert.equal(r.attempts, 1);
  const rf = fake.calls[0]!.options.responseFormat;
  assert.equal(rf?.type, 'json');
});

test('truncated JSON: one retry happens with the error text, then succeeds', async () => {
  const fake = fakeFactory({
    'anthropic/m': [{ text: '{"act":"tap","x":1,', finish: 'length' }, { text: '{"act":"tap","x":1,"y":2}' }],
  });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const r = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal(), step: 's' });
  assert.equal(r.attempts, 2);
  assert.equal(fake.calls.length, 2);
  const retryPrompt = promptText(fake.calls[1]!);
  assert.match(retryPrompt, /not valid JSON/);
  assert.match(retryPrompt, /cut off/);
  assert.equal(r.calls.length, 2, 'both requests are billed');
  assert.deepEqual(r.calls.map((c) => c.attempt), [1, 2]);
});

test('schema mismatch twice: exactly one repair retry, then the step fails', async () => {
  const fake = fakeFactory({ 'anthropic/m': [{ text: '{"act":"swipe","x":1,"y":2}' }, { text: '{"act":"tap"}' }, { text: 'unused' }] });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  await assert.rejects(
    client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() }),
    (e: unknown) => e instanceof StructuredOutputError && e.code === 'invalid-output' && e.validationErrors.length === 2,
  );
  assert.equal(fake.calls.length, 2);
  assert.match(promptText(fake.calls[1]!), /does not match the schema/);
  assert.match(promptText(fake.calls[1]!), /act/);
});

test('structured call errors carry the usage of the replies that were paid for', async () => {
  {
    const fake = fakeFactory({ 'anthropic/m': [{ text: '{"act":"swipe","x":1,"y":2}', inputTokens: 10, outputTokens: 3 }, { text: '{"act":"tap"}', inputTokens: 20, outputTokens: 4 }] });
    const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
    const err = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() }).catch((e: unknown) => e);
    assert.ok(err instanceof StructuredOutputError);
    assert.deepEqual([err.usage?.inputTokens, err.usage?.outputTokens], [30, 7]);
  }
  {
    // The repair retry fails at the provider: the first (invalid) reply is still reported.
    const fake = fakeFactory({ 'anthropic/m': [{ text: '{"act":"swipe","x":1,"y":2}', inputTokens: 10, outputTokens: 3 }, apiError(400)] });
    const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory, runtime: noSleep });
    const err = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() }).catch((e: unknown) => e);
    assert.ok(err instanceof LlmProviderError);
    assert.deepEqual([err.usage?.inputTokens, err.usage?.outputTokens], [10, 3]);
  }
  {
    // The repair retry times out: the first reply is still reported on the timeout error.
    const fake = fakeFactory({ 'anthropic/m': [{ text: '{"act":"swipe","x":1,"y":2}', inputTokens: 10, outputTokens: 3 }, 'hang', 'hang'] });
    const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory, runtime: noSleep });
    const err = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal(), timeoutMs: 20 }).catch((e: unknown) => e);
    assert.ok(err instanceof LlmTimeoutError);
    assert.deepEqual([err.usage?.inputTokens, err.usage?.outputTokens], [10, 3]);
  }
  {
    // Nothing was answered: no usage.
    const fake = fakeFactory({ 'anthropic/m': [apiError(400)] });
    const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory, runtime: noSleep });
    const err = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() }).catch((e: unknown) => e);
    assert.ok(err instanceof LlmProviderError);
    assert.equal(err.usage, undefined);
  }
});

test('providers without native structured output get the schema in the instructions', async () => {
  const fake = fakeFactory({ 'ollama/llama3': [{ text: '```json\n{"act":"type","x":0,"y":0}\n```' }] }, { structuredOutputs: false });
  const client = new LlmClient({ config: { default: 'ollama/llama3' }, env: {}, modelFactory: fake.factory });
  const r = await client.generateStructured({ role: 'planner', system: 'You are a tester.', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.equal(r.value.act, 'type');
  const sys = fake.calls[0]!.options.prompt.find((m) => m.role === 'system');
  assert.ok(sys && typeof sys.content === 'string' && sys.content.includes('You are a tester.') && sys.content.includes('"enum":["tap","type"]'));
  assert.equal(r.usage.costUsd, 0, 'local models are free');
});

test('Anthropic without native structured output sends no output spec and parses the JSON reply', async () => {
  // Anthropic's grammar compiler rejects large schemas (HTTP 400), so with structuredOutputs off the
  // schema goes in the instructions only. Other providers keep their JSON mode (the case above).
  const fake = fakeFactory({ 'anthropic/m': [{ text: '```json\n{"act":"tap","x":1,"y":2}\n```' }] }, { structuredOutputs: false });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const r = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.equal(r.value.act, 'tap');
  assert.equal(fake.calls[0]!.options.responseFormat, undefined, 'no output spec sent');
  const sys = fake.calls[0]!.options.prompt.find((m) => m.role === 'system');
  assert.ok(sys && typeof sys.content === 'string' && sys.content.includes('"enum":["tap","type"]'), 'schema in the instructions');
});

test('Anthropic with native structured output still sends the output spec', async () => {
  const fake = fakeFactory({ 'anthropic/m': [{ text: '{"act":"tap","x":1,"y":2}' }] }, { structuredOutputs: true });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.equal(fake.calls[0]!.options.responseFormat?.type, 'json');
});

test('anthropic-style prompt caching marks the system prompt and flagged messages', async () => {
  const fake = fakeFactory({ 'anthropic/m': [{ text: 'ok' }] }, { cacheStyle: 'anthropic' });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  await client.generateText({
    role: 'planner',
    system: 'stable rules',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'history' }], cache: true },
      { role: 'user', content: [{ type: 'text', text: 'now' }, { type: 'image', image: png, mediaType: 'image/png' }] },
    ],
    signal: signal(),
  });
  const prompt = fake.calls[0]!.options.prompt;
  const sys = prompt[0]!;
  assert.deepEqual(sys.providerOptions, { anthropic: { cacheControl: { type: 'ephemeral' } } });
  assert.deepEqual(prompt[1]!.providerOptions, { anthropic: { cacheControl: { type: 'ephemeral' } } });
  assert.equal(prompt[2]!.providerOptions, undefined);
  const last = prompt[2]!;
  assert.ok(last.role === 'user' && last.content.some((p) => p.type === 'file' && p.mediaType === 'image/png'));
});

test('OpenAI calls disable strict JSON schema so optional fields work', async () => {
  const fake = fakeFactory({ 'openai/gpt-5': [{ text: '{"a":1}' }] });
  const client = new LlmClient({ config: { default: 'openai/gpt-5' }, env: {}, modelFactory: fake.factory });
  await client.generateStructured({ role: 'planner', schema: z.object({ a: z.number(), b: z.string().optional() }), messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.deepEqual(fake.calls[0]!.options.providerOptions, { openai: { strictJsonSchema: false } });
});

test('timeouts above the timer limit are config errors, not 1 ms timeouts', async () => {
  // The reviewer's case: 3e9 ms used to overflow setTimeout and fire after 1 ms.
  assert.throws(() => new LlmClient({ config: { default: 'anthropic/x', timeoutMs: 3_000_000_000 }, env: {} }), ConfigError);
  const fake = fakeFactory({ 'anthropic/x': [{ text: 'hi' }] });
  const client = new LlmClient({ config: { default: 'anthropic/x' }, env: {}, modelFactory: fake.factory });
  await assert.rejects(
    client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal(), timeoutMs: 3_000_000_000 }),
    (e: unknown) => e instanceof ConfigError && /30 min/.test(e.message),
  );
  assert.equal(fake.calls.length, 0);
});

test('budget: parallel calls reserve their estimated cost, queue, and cannot all start under one limit', async () => {
  // ~1M input tokens per prompt on Opus 5.5 ($4/M input) against a $5 run limit.
  const prompt = 'x'.repeat(4_000_000);
  const fake = fakeFactory({ 'anthropic/claude-opus-5-5': Array.from({ length: 5 }, () => ({ text: 'hi', inputTokens: 1_000_000, outputTokens: 0 })) });
  const meter = new CostMeter({ run: { usd: 5 } });
  const client = new LlmClient({ config: { default: 'anthropic/claude-opus-5-5', roles: { planner: { maxOutputTokens: 1000 } } }, env: {}, modelFactory: fake.factory, meter });
  const rs = await Promise.allSettled(Array.from({ length: 5 }, () => client.generateText({ role: 'planner', messages: [{ role: 'user', content: prompt }], signal: signal() })));
  const ok = rs.filter((r) => r.status === 'fulfilled');
  const refused = rs.filter((r) => r.status === 'rejected' && r.reason instanceof BudgetExceeded);
  // The first call runs; the others wait for it rather than failing with $0 spent. With $4 of $5
  // spent the next one runs alone (overshoot bounded by one call); the rest then see the
  // limit reached and are refused.
  assert.equal(ok.length, 2);
  assert.equal(refused.length, 3);
  assert.equal(fake.calls.length, 2, 'refused calls never reach the provider');
  assert.equal(meter.total().costUsd, 8);
  assert.equal(meter.calls().length, 2, 'every billed request has its result returned');
  assert.ok(rs.some((r) => r.status === 'fulfilled' && r.value.budgetExceeded), 'the overshooting reply reports the overrun');
});

test('timed-out and aborted requests are recorded with their outcome', async () => {
  const fake = fakeFactory({ 'anthropic/m': ['hang', 'hang', 'hang'] });
  const meter = new CostMeter();
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, meter, modelFactory: fake.factory });
  await assert.rejects(client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal(), timeoutMs: 20, testId: 't', step: 's1' }), LlmTimeoutError);
  const ac = new AbortController();
  const p = client.generateText({ role: 'grounder', messages: [{ role: 'user', content: 'x' }], signal: ac.signal, testId: 't' });
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(p, LlmAbortedError);
  const calls = meter.calls('t');
  assert.deepEqual(calls.map((c) => [c.role, c.outcome, c.usage.costUsd]), [['planner', 'timeout', 0], ['planner', 'timeout', 0], ['grounder', 'aborted', 0]]);
  assert.equal(calls[0]!.step, 's1');
});

test('structured output: validates the structured output text, not commentary with braces', async () => {
  const fake = fakeFactory({
    'anthropic/m': [{ text: 'Thinking about {the button} first. {"act":"tap","x":1,"y":2}', structuredText: '{"act":"tap","x":1,"y":2}' }],
  });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const r = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.deepEqual(r.value, { act: 'tap', x: 1, y: 2 });
  assert.equal(r.attempts, 1, 'no repair retry needed');
  assert.equal(fake.calls.length, 1);
});

test('openai-compatible and ollama calls disable strict JSON schema', async () => {
  for (const id of ['openai-compatible/m', 'ollama/llama3']) {
    const fake = fakeFactory({ [id]: [{ text: '{"a":1}' }] });
    const client = new LlmClient({ config: { default: id }, env: { OPENAI_BASE_URL: 'http://localhost:1/v1' }, modelFactory: fake.factory });
    await client.generateStructured({ role: 'planner', schema: z.object({ a: z.number() }), messages: [{ role: 'user', content: 'x' }], signal: signal() });
    assert.deepEqual(fake.calls[0]!.options.providerOptions, { openaiCompatible: { strictJsonSchema: false } });
  }
});

test('settings a model rejects are dropped with a warning instead of being sent', async () => {
  const fake = fakeFactory({ 'anthropic/claude-opus-5-5': [{ text: 'ok' }], 'anthropic/claude-haiku-4-5': [{ text: 'ok' }] });
  const warnings: string[] = [];
  const client = new LlmClient({
    config: {
      default: 'anthropic/claude-opus-5-5',
      roles: { planner: { reasoningEffort: 'none', temperature: 0 }, grounder: { model: 'anthropic/claude-haiku-4-5', reasoningEffort: 'none', temperature: 0 } },
    },
    env: {},
    modelFactory: fake.factory,
    runtime: { warn: (w) => warnings.push(w) },
  });
  await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: signal() });
  await client.generateText({ role: 'grounder', messages: [{ role: 'user', content: 'x' }], signal: signal() });
  const opus = fake.calls[0]!.options;
  assert.equal(opus.temperature, undefined);
  assert.equal(opus.reasoning, undefined);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.some((w) => /reasoningEffort "none"/.test(w)) && warnings.some((w) => /temperature/.test(w)));
  // Older models still get what was configured.
  const haiku = fake.calls[1]!.options;
  assert.equal(haiku.temperature, 0);
  assert.equal(haiku.reasoning, 'none');
});

test('a long-lived caller signal does not accumulate listeners across calls', async () => {
  const fake = fakeFactory({ 'anthropic/m': Array.from({ length: 50 }, () => ({ text: 'ok' })) });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const runSignal = new AbortController().signal;
  for (let i = 0; i < 50; i++) await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'x' }], signal: runSignal });
  assert.equal(getEventListeners(runSignal, 'abort').length, 0);
});

test('repair retry: the echoed reply and the error text are capped, within REPAIR_MAX_CHARS', async () => {
  const runaway = `{"act":"tap","x":"${'z'.repeat(9000)}`;
  const fake = fakeFactory({ 'anthropic/m': [{ text: runaway, finish: 'length' }, { text: '{"act":"tap","x":1,"y":2}' }] });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const original = 'x';
  const r = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: original }], signal: signal() });
  assert.equal(r.attempts, 2);
  const retry = fake.calls[1]!.options.prompt as { role: string; content: string | { type: string; text?: string }[] }[];
  const text = (m: (typeof retry)[number]) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join(''));
  const assistant = retry.find((m) => m.role === 'assistant')!;
  assert.equal(text(assistant), `${runaway.slice(0, REPAIR_REPLY_MAX_CHARS)}…(${runaway.length} chars)`);
  const added = retry.filter((m) => m.role !== 'system').map(text).join('').length - original.length;
  assert.ok(added <= REPAIR_MAX_CHARS, `${added} > ${REPAIR_MAX_CHARS}`);
  assert.match(promptText(fake.calls[1]!), /cut off at the output token limit/, 'the truncation note survives the cap');

  // A very long validation error is cut to REPAIR_ERROR_MAX_CHARS with its marker.
  const turn = repairTurn('', 'e'.repeat(5000), false);
  assert.equal(turn[0]!.content, '(empty reply)');
  assert.ok((turn[1]!.content as string).includes(`${'e'.repeat(REPAIR_ERROR_MAX_CHARS)}…(5000 chars)`));
  assert.ok(!(turn[1]!.content as string).includes('e'.repeat(REPAIR_ERROR_MAX_CHARS + 1)));
  const longest = repairTurn('r'.repeat(1e6), 'e'.repeat(1e6), true).map((m) => (m.content as string).length).reduce((a, b) => a + b, 0);
  assert.ok(longest <= REPAIR_MAX_CHARS, `${longest} > ${REPAIR_MAX_CHARS}`);
});

test('json tool: the reply is asked for as a `reply` tool call and read from its input; the schema text stays out of the prompt', async () => {
  const fake = fakeFactory({ 'anthropic/m': [{ text: '', toolCall: { name: 'reply', input: { act: 'tap', x: 1, y: 2 } } }] }, { structuredOutputs: false, jsonTool: true });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const r = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.deepEqual(r.value, { act: 'tap', x: 1, y: 2 });
  assert.equal(r.attempts, 1);
  const opts = fake.calls[0]!.options;
  assert.equal(opts.responseFormat, undefined, 'no output spec sent');
  assert.deepEqual(opts.tools?.map((t) => t.name), ['reply']);
  assert.deepEqual(opts.toolChoice, { type: 'auto' });
  const sys = opts.prompt.find((m) => m.role === 'system');
  assert.ok(sys && typeof sys.content === 'string' && sys.content.includes('calling the `reply` tool') && !sys.content.includes('"enum":["tap","type"]'));
});

test('json tool: a plain JSON text reply is still accepted; an invalid tool input gets a repair turn that asks for the tool again', async () => {
  const fake = fakeFactory({
    'anthropic/m': [
      { text: '{"act":"tap","x":1,"y":2}' },
      { text: '', toolCall: { name: 'reply', input: { act: 'jump' } } },
      { text: '', toolCall: { name: 'reply', input: { act: 'type', x: 3, y: 4 } } },
    ],
  }, { structuredOutputs: false, jsonTool: true });
  const client = new LlmClient({ config: { default: 'anthropic/m' }, env: {}, modelFactory: fake.factory });
  const first = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.equal(first.value.act, 'tap');
  const second = await client.generateStructured({ role: 'planner', schema: Action, messages: [{ role: 'user', content: 'x' }], signal: signal() });
  assert.equal(second.value.act, 'type');
  assert.equal(second.attempts, 2);
  const repair = promptText(fake.calls[2]!);
  assert.match(repair, /\{\\"act\\":\\"jump\\"\}/, 'the rejected tool input is shown back');
  assert.match(repair, /Call the reply tool again/);
});

test('a provider error does not hold the credentials of its base URL', async () => {
  const config = {
    default: 'proxy/m', roles: {}, pricing: {}, batchActions: 1, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    providers: { proxy: { type: 'openai-compatible' as const, baseUrl: 'http://alice:pa55word@127.0.0.1:1/v1' } },
  };
  const client = new LlmClient({ config, env: {} });
  await assert.rejects(client.generateText({ role: 'planner', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }], signal: signal() }), (err: Error) => {
    assert.ok(err instanceof LlmProviderError, String(err));
    assert.match(err.message, /http:\/\/127\.0\.0\.1:1\/v1/);
    assert.doesNotMatch(err.message, /alice|pa55word/);
    return true;
  });
});

test('a provider error does not hold the query values of its base URL', async () => {
  const config = {
    default: 'proxy/m', roles: {}, pricing: {}, batchActions: 1, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    providers: { proxy: { type: 'openai-compatible' as const, baseUrl: 'http://alice:pa55word@127.0.0.1:1/v1?key=FAKETOKEN123&v=2' } },
  };
  const client = new LlmClient({ config, env: {} });
  await assert.rejects(client.generateText({ role: 'planner', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }], signal: signal() }), (err: Error) => {
    assert.match(err.message, /http:\/\/127\.0\.0\.1:1\/v1\?key=\*\*\*&v=\*\*\*/);
    assert.doesNotMatch(err.message, /FAKETOKEN123|alice|pa55word/);
    return true;
  });
});

test('a provider error does not hold a key in the path of its base URL', async () => {
  const config = {
    default: 'proxy/m', roles: {}, pricing: {}, batchActions: 1, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    providers: { proxy: { type: 'openai-compatible' as const, baseUrl: 'http://alice:pa55word@127.0.0.1:1/proxy/sk-live-4f9a8b7c6d5e4f3a2b1c/v1' } },
  };
  const client = new LlmClient({ config, env: {} });
  await assert.rejects(client.generateText({ role: 'planner', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }], signal: signal() }), (err: Error) => {
    assert.match(err.message, /http:\/\/127\.0\.0\.1:1\/proxy\/\*\*\*\/v1/);
    assert.doesNotMatch(err.message, /sk-live|4f9a8b7c/);
    return true;
  });
});
