import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { LlmClient } from './client.js';
import { capabilitiesFor, defaultModelFactory } from './adapters.js';
import { loadProvidersConfig, resolveProvider, resolveRoleModel } from './config.js';
import { ConfigError } from './errors.js';

interface Seen { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }

/** A local HTTP server that answers like an OpenAI-compatible or Anthropic endpoint. */
async function fakeEndpoint(t: TestContext, reply: (seen: Seen) => unknown): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const s = { url: req.url ?? '', headers: req.headers, body: data ? JSON.parse(data) : {} };
      seen.push(s);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(reply(s)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const chatCompletion = (content: string) => ({
  id: 'c1', object: 'chat.completion', created: 0, model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
});

test('local Ollama: calls go to the baseUrl with no API key', async (t) => {
  const ep = await fakeEndpoint(t, () => chatCompletion('hello'));
  const client = new LlmClient({ config: { default: 'ollama/llama3.2-vision', providers: { ollama: { baseUrl: `${ep.baseUrl}/v1` } } }, env: {} });
  const r = await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });
  assert.equal(r.text, 'hello');
  assert.equal(ep.seen[0]!.url, '/v1/chat/completions');
  assert.equal(ep.seen[0]!.headers.authorization, undefined);
  assert.equal(ep.seen[0]!.body.model, 'llama3.2-vision');
  assert.equal(r.usage.inputTokens, 11);
  assert.equal(r.usage.costUsd, 0);
});

test('OpenAI-compatible gateway: OPENAI_BASE_URL, extra headers and key are used', async (t) => {
  const ep = await fakeEndpoint(t, () => chatCompletion('{"ok":true}'));
  const env = { OPENAI_BASE_URL: `${ep.baseUrl}/v1`, OPENAI_API_KEY: 'sk-test' };
  const client = new LlmClient({
    config: { default: 'openai-compatible/my-model', providers: { 'openai-compatible': { headers: { 'x-gateway': 'yes' } } } },
    env,
  });
  const r = await client.generateStructured({ role: 'planner', schema: z.object({ ok: z.boolean() }), messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });
  assert.deepEqual(r.value, { ok: true });
  assert.equal(ep.seen[0]!.url, '/v1/chat/completions');
  assert.equal(ep.seen[0]!.headers.authorization, 'Bearer sk-test');
  assert.equal(ep.seen[0]!.headers['x-gateway'], 'yes');
  // No native structured outputs assumed: the schema travels in the system prompt.
  assert.match(JSON.stringify(ep.seen[0]!.body.messages), /JSON Schema/);
});

test('openai with a custom baseUrl uses Chat Completions (Azure, vLLM, LiteLLM)', async (t) => {
  const ep = await fakeEndpoint(t, () => chatCompletion('yo'));
  const client = new LlmClient({ config: { default: 'openai/gpt-5' }, env: { OPENAI_BASE_URL: `${ep.baseUrl}/v1`, OPENAI_API_KEY: 'k' } });
  const r = await client.generateText({ role: 'planner', messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal });
  assert.equal(r.text, 'yo');
  assert.equal(ep.seen[0]!.url, '/v1/chat/completions');
});

test('anthropic with a custom baseUrl: z.record schemas are sent without propertyNames, cache control applied', async (t) => {
  const ep = await fakeEndpoint(t, (s) => {
    const tools = s.body.tools as Array<{ name: string }> | undefined;
    const content = tools?.length
      ? [{ type: 'tool_use', id: 'tu1', name: tools[0]!.name, input: { labels: { a: 1 } } }]
      : [{ type: 'text', text: '{"labels":{"a":1}}' }];
    return {
      id: 'msg1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content,
      stop_reason: tools?.length ? 'tool_use' : 'end_turn', stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0 },
    };
  });
  const client = new LlmClient({ config: { default: 'anthropic/claude-sonnet-5-5' }, env: { ANTHROPIC_BASE_URL: `${ep.baseUrl}/v1`, ANTHROPIC_API_KEY: 'k' } });
  const r = await client.generateStructured({
    role: 'planner',
    system: 'rules',
    schema: z.object({ labels: z.record(z.string(), z.number()) }),
    messages: [{ role: 'user', content: 'go' }],
    signal: new AbortController().signal,
  });
  assert.deepEqual(r.value, { labels: { a: 1 } });
  const body = JSON.stringify(ep.seen[0]!.body);
  assert.doesNotMatch(body, /propertyNames/);
  assert.match(body, /"cache_control":\{"type":"ephemeral"\}/);
  assert.equal(ep.seen[0]!.headers['x-api-key'], 'k');
  assert.equal(r.usage.cachedInputTokens, 4000);
  assert.equal(r.usage.inputTokens, 5000);
});

test('missing keys and settings are config errors, not runtime surprises', () => {
  const ref = (id: string, raw: object = {}) => {
    const cfg = loadProvidersConfig({ default: id, ...raw }, {});
    const r = resolveRoleModel('planner', cfg, {});
    return () => defaultModelFactory(r, resolveProvider(r.provider, cfg, {}).settings, {});
  };
  assert.throws(ref('anthropic/claude-sonnet-5-5'), /ANTHROPIC_API_KEY/);
  assert.throws(ref('openai/gpt-5'), /OPENAI_API_KEY/);
  assert.throws(ref('google/gemini-2.5-flash'), /GOOGLE_GENERATIVE_AI_API_KEY/);
  assert.throws(ref('google-vertex/gemini-2.5-flash'), (e: unknown) => e instanceof ConfigError && /project/.test(e.message));
  assert.throws(ref('amazon-bedrock/anthropic.claude-sonnet-5-5'), /region/);
  assert.throws(ref('anthropic/x', { providers: { anthropic: { apiKeyEnv: 'MY_KEY' } } }), /MY_KEY/);
});

test('vertex uses ADC (no API key needed) and routes Claude models to the Anthropic-on-Vertex client', () => {
  const cfg = loadProvidersConfig({ default: 'google-vertex/gemini-2.5-pro', roles: { verifier: { model: 'google-vertex/claude-sonnet-5-5' } }, providers: { 'google-vertex': { project: 'p', location: 'us-central1' } } }, {});
  const g = resolveRoleModel('planner', cfg, {});
  const c = resolveRoleModel('verifier', cfg, {});
  const settings = resolveProvider('google-vertex', cfg, {}).settings;
  const gm = defaultModelFactory(g, settings, {});
  const cm = defaultModelFactory(c, settings, {});
  assert.match(String((gm.model as { provider: string }).provider), /vertex/);
  assert.match(String((cm.model as { provider: string }).provider), /anthropic/);
  assert.equal(cm.capabilities.cacheStyle, 'anthropic');
  assert.equal(gm.capabilities.cacheStyle, 'none');
});

test('bedrock builds with a region and uses cache points', () => {
  const cfg = loadProvidersConfig({ default: 'amazon-bedrock/us.anthropic.claude-sonnet-5-5-v1:0' }, {});
  const r = resolveRoleModel('planner', cfg, {});
  const m = defaultModelFactory(r, {}, { AWS_REGION: 'us-east-1' });
  assert.equal(m.capabilities.cacheStyle, 'bedrock');
});

test('capabilities: prompt cache can be turned off; structured output defaults per provider', () => {
  const r = resolveRoleModel('planner', loadProvidersConfig({ default: 'anthropic/x' }, {}), {});
  assert.equal(capabilitiesFor('anthropic', r, { promptCache: false }).cacheStyle, 'none');
  assert.equal(capabilitiesFor('ollama', r, {}).structuredOutputs, false);
  assert.equal(capabilitiesFor('ollama', r, { structuredOutputs: true }).structuredOutputs, true);
  assert.equal(capabilitiesFor('google', r, {}).structuredOutputs, true);
});
