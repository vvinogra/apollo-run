import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TIMEOUT_MS, loadProvidersConfig, parseModelId, resolveRoleModel, ProvidersConfig } from './config.js';
import { ConfigError } from './errors.js';

test('roles fall back to the default model', () => {
  const cfg = loadProvidersConfig({ default: 'anthropic/claude-sonnet-5-5', roles: { grounder: { model: 'google/gemini-2.5-flash' } } }, {});
  assert.equal(resolveRoleModel('planner', cfg, {}).id, 'anthropic/claude-sonnet-5-5');
  assert.equal(resolveRoleModel('verifier', cfg, {}).id, 'anthropic/claude-sonnet-5-5');
  const g = resolveRoleModel('grounder', cfg, {});
  assert.deepEqual([g.provider, g.kind, g.model], ['google', 'google', 'gemini-2.5-flash']);
  assert.equal(g.timeoutMs, 60_000);
});

test('no model for a role is a config error', () => {
  const cfg = loadProvidersConfig({}, {});
  assert.throws(() => resolveRoleModel('planner', cfg, {}), ConfigError);
});

test('env overrides: APPOLO_MODEL, APPOLO_MODEL_<ROLE>, APPOLO_LLM_TIMEOUT_MS', () => {
  const env = { APPOLO_MODEL: 'openai/gpt-5', APPOLO_MODEL_GROUNDER: 'openai/gpt-5-mini', APPOLO_LLM_TIMEOUT_MS: '1234' };
  const cfg = loadProvidersConfig({ default: 'anthropic/x', roles: { grounder: { reasoningEffort: 'low' } } }, env);
  assert.equal(resolveRoleModel('planner', cfg, env).id, 'openai/gpt-5');
  const g = resolveRoleModel('grounder', cfg, env);
  assert.equal(g.id, 'openai/gpt-5-mini');
  assert.equal(g.reasoningEffort, 'low');
  assert.equal(g.timeoutMs, 1234);
  assert.throws(() => loadProvidersConfig({}, { APPOLO_MODEL: 'nope' }), ConfigError);
});

test('model ids keep slashes after the provider (OpenRouter style)', () => {
  assert.deepEqual(parseModelId('openrouter/anthropic/claude-sonnet-5-5'), { provider: 'openrouter', model: 'anthropic/claude-sonnet-5-5' });
  assert.throws(() => parseModelId('gpt-5'), ConfigError);
});

test('custom endpoint: OpenAI-compatible baseUrl and headers from config', () => {
  const cfg = loadProvidersConfig({
    default: 'openrouter/anthropic/claude-sonnet-5-5',
    providers: { openrouter: { type: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', headers: { 'X-Title': 'appolo' }, apiKeyEnv: 'OPENROUTER_API_KEY' } },
  }, {}, { trusted: true });
  const ref = resolveRoleModel('planner', cfg, { OPENAI_BASE_URL: 'http://ignored' });
  assert.equal(ref.kind, 'openai-compatible');
  assert.equal(ref.baseUrl, 'https://openrouter.ai/api/v1');
  assert.deepEqual(ref.headers, { 'X-Title': 'appolo' });
});

test('custom endpoint: OPENAI_BASE_URL applies to openai and openai-compatible', () => {
  const env = { OPENAI_BASE_URL: 'https://my-azure.example/openai/v1' };
  const cfg = loadProvidersConfig({ default: 'openai-compatible/my-model', roles: { grounder: { model: 'openai/gpt-5' } } }, env);
  assert.equal(resolveRoleModel('planner', cfg, env).baseUrl, env.OPENAI_BASE_URL);
  assert.equal(resolveRoleModel('grounder', cfg, env).baseUrl, env.OPENAI_BASE_URL);
});

test('openai-compatible without a baseUrl is a config error', () => {
  const cfg = loadProvidersConfig({ default: 'openai-compatible/m' }, {});
  assert.throws(() => resolveRoleModel('planner', cfg, {}), /baseUrl/);
});

test('ollama defaults to localhost and honours OLLAMA_BASE_URL', () => {
  const cfg = loadProvidersConfig({ default: 'ollama/llama3.2-vision' }, {});
  assert.equal(resolveRoleModel('planner', cfg, {}).baseUrl, 'http://localhost:11434/v1');
  assert.equal(resolveRoleModel('planner', cfg, { OLLAMA_BASE_URL: 'http://gpu:11434/v1' }).baseUrl, 'http://gpu:11434/v1');
});

test('unknown provider names are rejected; built-ins cannot be retyped', () => {
  assert.throws(() => resolveRoleModel('planner', loadProvidersConfig({ default: 'mystery/m' }, {}), {}), /Unknown provider/);
  const cfg = loadProvidersConfig({ default: 'openai/m', providers: { openai: { type: 'anthropic' } } }, {});
  assert.throws(() => resolveRoleModel('planner', cfg, {}), /built-in/);
});

test('schema rejects unknown keys and raw API keys in the file', () => {
  assert.throws(() => loadProvidersConfig({ default: 'anthropic/x', apiKey: 'sk-123' }, {}), ConfigError);
  assert.throws(() => loadProvidersConfig({ providers: { anthropic: { apiKey: 'sk-123' } } }, {}), ConfigError);
  assert.equal(ProvidersConfig.safeParse({ roles: { planner: { reasoningEffort: 'huge' } } }).success, false);
});

test('timeouts and retry delays are capped at 30 minutes', () => {
  assert.throws(() => loadProvidersConfig({ timeoutMs: 3_000_000_000 }, {}), (e: unknown) => e instanceof ConfigError && /30 min/.test(e.message));
  assert.throws(() => loadProvidersConfig({ roles: { planner: { timeoutMs: 2 ** 31 } } }, {}), ConfigError);
  assert.throws(() => loadProvidersConfig({ retry: { maxDelayMs: 2 ** 31 } }, {}), ConfigError);
  assert.throws(() => loadProvidersConfig({}, { APPOLO_LLM_TIMEOUT_MS: '3000000000' }), /30 min/);
  assert.equal(loadProvidersConfig({ timeoutMs: MAX_TIMEOUT_MS }, {}).timeoutMs, MAX_TIMEOUT_MS);
});

test('credential headers cannot be literal values in the file; headersEnv names env vars', () => {
  for (const name of ['Authorization', 'api-key', 'X-API-Key', 'proxy-authorization']) {
    assert.throws(
      () => loadProvidersConfig({ providers: { gw: { type: 'openai-compatible', baseUrl: 'https://gw.example/v1', headers: { [name]: 'Bearer sk-123' } } } }, {}),
      (e: unknown) => e instanceof ConfigError && /headersEnv/.test(e.message),
    );
  }
  assert.throws(() => loadProvidersConfig({ providers: { gw: { headersEnv: { Authorization: 'not a var' } } } }, {}), ConfigError);
  const cfg = loadProvidersConfig({ default: 'gw/m', providers: { gw: { type: 'openai-compatible', baseUrl: 'https://gw.example/v1', headersEnv: { Authorization: 'GW_AUTH' } } } }, { APPOLO_TRUSTED_CREDENTIAL_ENVS: 'OTHER, GW_AUTH' });
  assert.deepEqual(resolveRoleModel('planner', cfg, { GW_AUTH: 'Bearer t' }).headers, { Authorization: 'Bearer t' });
  assert.throws(() => resolveRoleModel('planner', cfg, {}), /GW_AUTH is not set/);
});
