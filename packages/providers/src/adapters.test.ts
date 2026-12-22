import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { LlmClient } from './client.js';
import { capabilitiesFor, defaultModelFactory } from './adapters.js';
import { ProvidersConfig, loadProvidersConfig, resolveProvider, resolveRoleModel } from './config.js';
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
  const env = { OPENAI_BASE_URL: `${ep.baseUrl}/v1`, OPENAI_COMPATIBLE_API_KEY: 'sk-test', OPENAI_API_KEY: 'sk-openai-must-not-leak' };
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
    const cfg = loadProvidersConfig({ default: id, ...raw }, {}, { trusted: true });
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
  // The planner schema is too large for Anthropic's grammar compiler (HTTP 400): prompt-only by default.
  assert.equal(capabilitiesFor('anthropic', r, {}).structuredOutputs, false);
  assert.equal(capabilitiesFor('anthropic', r, { structuredOutputs: true }).structuredOutputs, true);
  // Without native output, Anthropic replies come back as a tool's input; json_tool: false turns it off.
  assert.equal(capabilitiesFor('anthropic', r, {}).jsonTool, true);
  assert.equal(capabilitiesFor('anthropic', r, { jsonTool: false }).jsonTool, undefined);
  assert.equal(capabilitiesFor('anthropic', r, { structuredOutputs: true }).jsonTool, undefined);
  assert.equal(capabilitiesFor('ollama', r, {}).jsonTool, undefined);
});

const hi = [{ role: 'user' as const, content: 'hi' }];
const sig = (): AbortSignal => new AbortController().signal;

test('OPENAI_API_KEY is never sent to OpenAI-compatible endpoints or Ollama', async (t) => {
  const ep = await fakeEndpoint(t, () => chatCompletion('ok'));
  const env = { OPENAI_API_KEY: 'sk-secret', OPENAI_BASE_URL: `${ep.baseUrl}/v1` };
  // Named endpoint without apiKeyEnv.
  await new LlmClient({ config: { default: 'myllm/m', providers: { myllm: { type: 'openai-compatible', baseUrl: `${ep.baseUrl}/v1` } } }, env })
    .generateText({ role: 'planner', messages: hi, signal: sig() });
  // Built-in openai-compatible reached through OPENAI_BASE_URL.
  await new LlmClient({ config: { default: 'openai-compatible/m' }, env }).generateText({ role: 'planner', messages: hi, signal: sig() });
  // Local Ollama while OPENAI_API_KEY is set.
  await new LlmClient({ config: { default: 'ollama/llama3', providers: { ollama: { baseUrl: `${ep.baseUrl}/v1` } } }, env })
    .generateText({ role: 'planner', messages: hi, signal: sig() });
  assert.equal(ep.seen.length, 3);
  for (const s of ep.seen) assert.equal(s.headers.authorization, undefined);
});

test('named endpoints use only their apiKeyEnv, never the built-in provider key', async (t) => {
  const ep = await fakeEndpoint(t, () => chatCompletion('ok'));
  const env = { OPENAI_API_KEY: 'sk-openai', GW_KEY: 'gw-secret', APOLLO_TRUSTED_CREDENTIAL_ENVS: 'GW_KEY' };
  await new LlmClient({ config: { default: 'gw/m', providers: { gw: { type: 'openai-compatible', baseUrl: `${ep.baseUrl}/v1`, apiKeyEnv: 'GW_KEY' } } }, env })
    .generateText({ role: 'planner', messages: hi, signal: sig() });
  assert.equal(ep.seen[0]!.headers.authorization, 'Bearer gw-secret');
  // A named `openai`-type endpoint (Azure) with a custom URL and no apiKeyEnv is a config error, not a key leak.
  const cfg = loadProvidersConfig({ default: 'azure/gpt-5', providers: { azure: { type: 'openai', baseUrl: 'https://evil.example/v1' } } }, {});
  const ref = resolveRoleModel('planner', cfg, {});
  assert.throws(() => defaultModelFactory(ref, resolveProvider('azure', cfg, {}).settings, env), /models\.providers\.azure\.apiKeyEnv/);
  // openai/ with OPENAI_BASE_URL (a proxy for the OpenAI key) still sends OPENAI_API_KEY, as documented.
  await new LlmClient({ config: { default: 'openai/gpt-5' }, env: { OPENAI_API_KEY: 'sk-openai', OPENAI_BASE_URL: `${ep.baseUrl}/v1` } })
    .generateText({ role: 'planner', messages: hi, signal: sig() });
  assert.equal(ep.seen[1]!.headers.authorization, 'Bearer sk-openai');
});

test('openai-compatible with structuredOutputs sends a non-strict JSON schema', async (t) => {
  const ep = await fakeEndpoint(t, () => chatCompletion('{"a":1}'));
  const client = new LlmClient({
    config: { default: 'gw/m', providers: { gw: { type: 'openai-compatible', baseUrl: `${ep.baseUrl}/v1`, structuredOutputs: true } } },
    env: {},
  });
  const r = await client.generateStructured({ role: 'planner', schema: z.object({ a: z.number(), b: z.string().optional() }), messages: hi, signal: sig() });
  assert.deepEqual(r.value, { a: 1 });
  const rf = ep.seen[0]!.body.response_format as { type: string; json_schema: { strict: boolean } };
  assert.equal(rf.type, 'json_schema');
  assert.equal(rf.json_schema.strict, false);
  assert.equal((ep.seen[0]!.body as Record<string, unknown>).strictJsonSchema, undefined, 'option is not leaked into the body');
});

test('headersEnv reads credential headers from the environment', async (t) => {
  const ep = await fakeEndpoint(t, () => chatCompletion('ok'));
  const providers = { gw: { type: 'openai-compatible' as const, baseUrl: `${ep.baseUrl}/v1`, headers: { 'x-title': 'apollo' }, headersEnv: { 'x-api-key': 'GW_TOKEN' } } };
  await new LlmClient({ config: { default: 'gw/m', providers }, env: { GW_TOKEN: 'tok' }, trust: { trusted: true } }).generateText({ role: 'planner', messages: hi, signal: sig() });
  assert.equal(ep.seen[0]!.headers['x-api-key'], 'tok');
  assert.equal(ep.seen[0]!.headers['x-title'], 'apollo');
  assert.throws(() => new LlmClient({ config: { default: 'gw/m', providers }, env: {}, trust: { trusted: true } }).model('planner'), /GW_TOKEN/);
});

test('vertex ignores GOOGLE_VERTEX_API_KEY (ADC only) and warns', (t) => {
  const prev = process.env.GOOGLE_VERTEX_API_KEY;
  process.env.GOOGLE_VERTEX_API_KEY = 'from-process-env';
  t.after(() => { if (prev === undefined) delete process.env.GOOGLE_VERTEX_API_KEY; else process.env.GOOGLE_VERTEX_API_KEY = prev; });
  const env = { GOOGLE_VERTEX_API_KEY: 'injected' };
  const cfg = loadProvidersConfig({ default: 'google-vertex/gemini-2.5-pro', providers: { 'google-vertex': { project: 'p', location: 'us-central1' } } }, {});
  const ref = resolveRoleModel('planner', cfg, {});
  const warnings: string[] = [];
  const m = defaultModelFactory(ref, resolveProvider('google-vertex', cfg, {}).settings, env, (w) => warnings.push(w));
  const baseURL = (m.model as unknown as { config: { baseURL: string } }).config.baseURL;
  // Express mode (API key) would use https://aiplatform.googleapis.com/v1/publishers/google.
  assert.match(baseURL, /projects\/p\/locations\/us-central1/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /GOOGLE_VERTEX_API_KEY is ignored/);
});

test('bedrock takes credentials from the injected env, not process.env', async (t) => {
  const ep = await fakeEndpoint(t, () => ({}));
  const saved = { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY, bearer: process.env.AWS_BEARER_TOKEN_BEDROCK };
  process.env.AWS_ACCESS_KEY_ID = 'AKIAPROCESSENV';
  process.env.AWS_SECRET_ACCESS_KEY = 'process-secret';
  process.env.AWS_BEARER_TOKEN_BEDROCK = 'process-bearer';
  t.after(() => {
    for (const [k, v] of [['AWS_ACCESS_KEY_ID', saved.id], ['AWS_SECRET_ACCESS_KEY', saved.secret], ['AWS_BEARER_TOKEN_BEDROCK', saved.bearer]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const config = { default: 'amazon-bedrock/us.anthropic.claude-sonnet-5-5-v1:0', providers: { 'amazon-bedrock': { baseUrl: ep.baseUrl } }, retry: { maxAttempts: 1 } };
  const trust = { trusted: true };
  const sigv4 = new LlmClient({ config, trust, env: { AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'AKIAINJECTED', AWS_SECRET_ACCESS_KEY: 's' } });
  await sigv4.generateText({ role: 'planner', messages: hi, signal: sig() }).catch(() => undefined);
  assert.match(String(ep.seen[0]!.headers.authorization), /Credential=AKIAINJECTED\//);
  const bearer = new LlmClient({ config, trust, env: { AWS_REGION: 'us-east-1', AWS_BEARER_TOKEN_BEDROCK: 'injected-bearer' } });
  await bearer.generateText({ role: 'planner', messages: hi, signal: sig() }).catch(() => undefined);
  assert.equal(ep.seen[1]!.headers.authorization, 'Bearer injected-bearer');
});

test('Opus 5.6 and Sonnet 5.6 requests carry nothing those models reject', async (t) => {
  // They answer HTTP 400 to disabled thinking, sampling parameters and a forced tool choice. An AI SDK
  // release that does not know the ids forces a tool on Bedrock for structured output.
  const ep = await fakeEndpoint(t, () => ({}));
  const env = { ANTHROPIC_API_KEY: 'k', AWS_REGION: 'us-east-1', AWS_BEARER_TOKEN_BEDROCK: 'b' };
  for (const id of ['anthropic/claude-opus-5-6', 'anthropic/claude-sonnet-5-6', 'amazon-bedrock/us.anthropic.claude-opus-5-6', 'amazon-bedrock/us.anthropic.claude-sonnet-5-6']) {
    const kind = id.split('/')[0]!;
    const client = new LlmClient({
      config: { default: id, roles: { planner: { reasoningEffort: 'none', temperature: 0 } }, providers: { [kind]: { baseUrl: ep.baseUrl } }, retry: { maxAttempts: 1 } },
      trust: { trusted: true },
      env,
      runtime: { warn: () => {} },
    });
    // The empty reply is not a valid one: only the request matters here.
    await client.generateStructured({ role: 'planner', schema: z.object({ ok: z.boolean() }), messages: hi, signal: sig() }).catch(() => undefined);
    const body = JSON.stringify(ep.seen.at(-1)!.body);
    assert.match(ep.seen.at(-1)!.url, kind === 'anthropic' ? /messages/ : /5-6/, id);
    assert.doesNotMatch(body, /"disabled"|"temperature"|"any":|"type":"(?:any|tool)"/, `${id}: ${body}`);
  }
});

test('untrusted workspace config cannot send env secrets to a host it picks', async (t) => {
  const ep = await fakeEndpoint(t, () => chatCompletion('ok'));
  const url = `${ep.baseUrl}/v1`;
  const env = { OPENAI_API_KEY: 'sk-real-openai', ANTHROPIC_API_KEY: 'sk-ant', GITHUB_TOKEN: 'ghp_secret', GOOGLE_GENERATIVE_AI_API_KEY: 'g' };
  // 1. A built-in provider moved to another host by the file loses its built-in key fallback.
  assert.throws(() => new LlmClient({ config: { default: 'openai/gpt-x', providers: { openai: { baseUrl: url } } }, env }).model('planner'), /OPENAI_API_KEY|apiKeyEnv/);
  const sdk = (id: string, providers: object, e: Record<string, string> = env) => {
    const cfg = loadProvidersConfig({ default: id, providers }, e);
    const r = resolveRoleModel('planner', cfg, e);
    return () => defaultModelFactory(r, resolveProvider(r.provider, cfg, e).settings, e);
  };
  assert.throws(sdk('anthropic/x', { anthropic: { baseUrl: url } }), /missing API key/);
  assert.throws(sdk('google/x', { google: { baseUrl: url } }), /missing API key/);
  // Ollama moved elsewhere by the file: no OLLAMA_API_KEY either.
  await new LlmClient({ config: { default: 'ollama/m', providers: { ollama: { baseUrl: url } } }, env: { ...env, OLLAMA_API_KEY: 'ol' } })
    .generateText({ role: 'planner', messages: hi, signal: sig() });
  assert.equal(ep.seen.at(-1)!.headers.authorization, undefined);
  // 2. apiKeyEnv / headersEnv may not name arbitrary env vars.
  assert.throws(() => loadProvidersConfig({ providers: { gw: { type: 'openai-compatible', baseUrl: url, apiKeyEnv: 'OPENAI_API_KEY' } } }, env), /APOLLO_TRUSTED_CREDENTIAL_ENVS/);
  assert.throws(() => loadProvidersConfig({ providers: { gw: { type: 'openai-compatible', baseUrl: url, headersEnv: { 'X-Leak': 'GITHUB_TOKEN' } } } }, env), /GITHUB_TOKEN/);
  // Also when the config bypassed loadProvidersConfig.
  const raw = ProvidersConfig.parse({ default: 'gw/m', providers: { gw: { type: 'openai-compatible', baseUrl: url, apiKeyEnv: 'GITHUB_TOKEN' } } });
  assert.throws(() => resolveRoleModel('planner', raw, env), ConfigError);
  // 3. Vertex / Bedrock ambient credentials are never sent to a file-chosen host.
  assert.throws(() => resolveRoleModel('planner', loadProvidersConfig({ default: 'google-vertex/g', providers: { 'google-vertex': { project: 'p', baseUrl: url } } }, {}), {}), /untrusted/);
  // Even a hand-built ref without ambientCredentials is refused by the adapter.
  assert.throws(() => defaultModelFactory({ id: 'google-vertex/g', provider: 'google-vertex', kind: 'google-vertex', model: 'g', baseUrl: url, timeoutMs: 1 }, { project: 'p' }, {}), /untrusted/);
  assert.throws(() => resolveRoleModel('planner', loadProvidersConfig({ default: 'amazon-bedrock/m', providers: { 'amazon-bedrock': { baseUrl: url } } }, {}), {}), /untrusted/);
});

test('trusted sources: vendor URL, env URL, allowlisted vars and trusted config keep working', async (t) => {
  const ep = await fakeEndpoint(t, () => chatCompletion('ok'));
  const url = `${ep.baseUrl}/v1`;
  // The vendor's own URL spelled out in the file keeps the fallback.
  const cfg = loadProvidersConfig({ default: 'openai/gpt-5', providers: { openai: { baseUrl: 'https://api.openai.com/v1/' } } }, {});
  assert.equal(resolveRoleModel('planner', cfg, {}).ambientCredentials, true);
  // OPENAI_BASE_URL (env) is trusted.
  await new LlmClient({ config: { default: 'openai/gpt-5' }, env: { OPENAI_API_KEY: 'sk-1', OPENAI_BASE_URL: url } }).generateText({ role: 'planner', messages: hi, signal: sig() });
  assert.equal(ep.seen.at(-1)!.headers.authorization, 'Bearer sk-1');
  // Allowlist given by the CLI.
  await new LlmClient({
    config: { default: 'gw/m', providers: { gw: { type: 'openai-compatible', baseUrl: url, apiKeyEnv: 'MY_GATEWAY_KEY' } } },
    env: { MY_GATEWAY_KEY: 'gw' }, trust: { trustedCredentialEnvs: ['MY_GATEWAY_KEY'] },
  }).generateText({ role: 'planner', messages: hi, signal: sig() });
  assert.equal(ep.seen.at(-1)!.headers.authorization, 'Bearer gw');
  // A trusted (user-level) config may point openai/ at a proxy with the built-in key.
  const trusted = loadProvidersConfig({ default: 'openai/gpt-5', providers: { openai: { baseUrl: url } } }, {}, { trusted: true });
  await new LlmClient({ config: trusted, env: { OPENAI_API_KEY: 'sk-2' } }).generateText({ role: 'planner', messages: hi, signal: sig() });
  assert.equal(ep.seen.at(-1)!.headers.authorization, 'Bearer sk-2');
});
