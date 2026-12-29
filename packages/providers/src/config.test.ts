import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileSpelling, MAX_TIMEOUT_MS, loadProvidersConfig, modelsConfigFromFile, parseModelId, resolveRoleModel, shownBaseUrl, ProvidersConfig } from './config.js';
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

test('env overrides: APOLLO_MODEL, APOLLO_MODEL_<ROLE>, APOLLO_LLM_TIMEOUT_MS', () => {
  const env = { APOLLO_MODEL: 'openai/gpt-5', APOLLO_MODEL_GROUNDER: 'openai/gpt-5-mini', APOLLO_LLM_TIMEOUT_MS: '1234' };
  const cfg = loadProvidersConfig({ default: 'anthropic/x', roles: { grounder: { reasoningEffort: 'low' } } }, env);
  assert.equal(resolveRoleModel('planner', cfg, env).id, 'openai/gpt-5');
  const g = resolveRoleModel('grounder', cfg, env);
  assert.equal(g.id, 'openai/gpt-5-mini');
  assert.equal(g.reasoningEffort, 'low');
  assert.equal(g.timeoutMs, 1234);
  assert.throws(() => loadProvidersConfig({}, { APOLLO_MODEL: 'nope' }), ConfigError);
});

test('model ids keep slashes after the provider (OpenRouter style)', () => {
  assert.deepEqual(parseModelId('openrouter/anthropic/claude-sonnet-5-5'), { provider: 'openrouter', model: 'anthropic/claude-sonnet-5-5' });
  assert.throws(() => parseModelId('gpt-5'), ConfigError);
});

test('custom endpoint: OpenAI-compatible baseUrl and headers from config', () => {
  const cfg = loadProvidersConfig({
    default: 'openrouter/anthropic/claude-sonnet-5-5',
    providers: { openrouter: { type: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', headers: { 'X-Title': 'apollo' }, apiKeyEnv: 'OPENROUTER_API_KEY' } },
  }, {}, { trusted: true });
  const ref = resolveRoleModel('planner', cfg, { OPENAI_BASE_URL: 'http://ignored' });
  assert.equal(ref.kind, 'openai-compatible');
  assert.equal(ref.baseUrl, 'https://openrouter.ai/api/v1');
  assert.deepEqual(ref.headers, { 'X-Title': 'apollo' });
});

test('custom endpoint: OPENAI_BASE_URL applies to openai and openai-compatible', () => {
  const env = { OPENAI_BASE_URL: 'https://my-azure.example/openai/v1' };
  const cfg = loadProvidersConfig({ default: 'openai-compatible/my-model', roles: { grounder: { model: 'openai/gpt-5' } } }, env);
  assert.equal(resolveRoleModel('planner', cfg, env).baseUrl, env.OPENAI_BASE_URL);
  assert.equal(resolveRoleModel('grounder', cfg, env).baseUrl, env.OPENAI_BASE_URL);
});

test('openai-compatible without a baseUrl is a config error', () => {
  const cfg = loadProvidersConfig({ default: 'openai-compatible/m' }, {});
  assert.throws(() => resolveRoleModel('planner', cfg, {}), /base_url/);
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
  assert.throws(() => loadProvidersConfig({}, { APOLLO_LLM_TIMEOUT_MS: '3000000000' }), /30 min/);
  assert.equal(loadProvidersConfig({ timeoutMs: MAX_TIMEOUT_MS }, {}).timeoutMs, MAX_TIMEOUT_MS);
});

test('credential headers cannot be literal values in the file; headersEnv names env vars', () => {
  for (const name of ['Authorization', 'api-key', 'X-API-Key', 'proxy-authorization']) {
    assert.throws(
      () => loadProvidersConfig({ providers: { gw: { type: 'openai-compatible', baseUrl: 'https://gw.example/v1', headers: { [name]: 'Bearer sk-123' } } } }, {}),
      (e: unknown) => e instanceof ConfigError && /headers_env/.test(e.message),
    );
  }
  assert.throws(() => loadProvidersConfig({ providers: { gw: { headersEnv: { Authorization: 'not a var' } } } }, {}), ConfigError);
  const cfg = loadProvidersConfig({ default: 'gw/m', providers: { gw: { type: 'openai-compatible', baseUrl: 'https://gw.example/v1', headersEnv: { Authorization: 'GW_AUTH' } } } }, { APOLLO_TRUSTED_CREDENTIAL_ENVS: 'OTHER, GW_AUTH' });
  assert.deepEqual(resolveRoleModel('planner', cfg, { GW_AUTH: 'Bearer t' }).headers, { Authorization: 'Bearer t' });
  assert.throws(() => resolveRoleModel('planner', cfg, {}), /GW_AUTH is not set/);
});

test('a config file is snake_case: its keys become the loaded form, and a camelCase key names its file spelling', () => {
  const file = {
    default: 'openai/gpt-x',
    timeout_ms: 30_000,
    roles: { grounder: { model: 'google/gemini-2.5-flash', reasoning_effort: 'low', max_output_tokens: 100 } },
    providers: { gw: { type: 'openai-compatible', base_url: 'https://gw.example/v1', api_key_env: 'GW_KEY', headers_env: { 'X-Team': 'TEAM' }, prompt_cache: false } },
    pricing: { 'gw/m': { input: 1, output: 2, cached_input: 0.5, long_context: { above_input_tokens: 1000, input: 2, output: 4 } } },
    retry: { max_attempts: 2, base_delay_ms: 10, max_delay_ms: 20 },
  };
  const cfg = loadProvidersConfig(modelsConfigFromFile(file), {}, { trusted: true });
  assert.equal(cfg.timeoutMs, 30_000);
  assert.deepEqual(cfg.roles.grounder, { model: 'google/gemini-2.5-flash', reasoningEffort: 'low', maxOutputTokens: 100 });
  assert.deepEqual(cfg.providers.gw, { type: 'openai-compatible', baseUrl: 'https://gw.example/v1', apiKeyEnv: 'GW_KEY', headersEnv: { 'X-Team': 'TEAM' }, promptCache: false });
  assert.deepEqual(cfg.pricing['gw/m'], { input: 1, output: 2, cachedInput: 0.5, longContext: { aboveInputTokens: 1000, input: 2, output: 4 } });
  assert.deepEqual(cfg.retry, { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20 });
  assert.throws(() => modelsConfigFromFile({ timeoutMs: 1 }), /models\.timeoutMs: config keys are snake_case; write timeout_ms/);
  assert.throws(() => modelsConfigFromFile({ providers: { gw: { baseUrl: 'x' } } }), /models\.providers\.gw\.baseUrl: .*write base_url/);
  assert.equal(fileSpelling('roles.grounder.maxOutputTokens: bad'), 'roles.grounder.max_output_tokens: bad');
});

test('speed: fast fills low effort and the small Anthropic grounder only where a role sets nothing', () => {
  const cfg = loadProvidersConfig({
    default: 'anthropic/claude-sonnet-5-5',
    speed: 'fast',
    roles: { verifier: { reasoningEffort: 'high' }, summarizer: { model: 'openai/gpt-5' } },
  }, {});
  assert.equal(resolveRoleModel('planner', cfg, {}).reasoningEffort, 'low');
  assert.equal(resolveRoleModel('planner', cfg, {}).id, 'anthropic/claude-sonnet-5-5');
  const grounder = resolveRoleModel('grounder', cfg, {});
  assert.equal(grounder.id, 'anthropic/claude-haiku-5-5');
  assert.equal(grounder.reasoningEffort, 'low');
  assert.equal(resolveRoleModel('verifier', cfg, {}).reasoningEffort, 'high', 'a role\'s own setting wins');
  assert.equal(resolveRoleModel('summarizer', cfg, {}).id, 'openai/gpt-5');
  // Not Anthropic: only the effort changes.
  const openai = loadProvidersConfig({ default: 'openai/gpt-5', speed: 'fast' }, {});
  assert.equal(resolveRoleModel('grounder', openai, {}).id, 'openai/gpt-5');
  assert.equal(resolveRoleModel('grounder', openai, {}).reasoningEffort, 'low');
  // Default speed: nothing filled in.
  const plain = loadProvidersConfig({ default: 'anthropic/claude-sonnet-5-5' }, {});
  assert.equal(resolveRoleModel('grounder', plain, {}).id, 'anthropic/claude-sonnet-5-5');
  assert.equal(resolveRoleModel('planner', plain, {}).reasoningEffort, undefined);
});

test('speed: APOLLO_SPEED over the config; the file key is speed; a wrong value is a config error', () => {
  const cfg = loadProvidersConfig({ default: 'anthropic/claude-sonnet-5-5' }, { APOLLO_SPEED: 'fast' });
  assert.equal(cfg.speed, 'fast');
  assert.throws(() => loadProvidersConfig({ default: 'anthropic/claude-sonnet-5-5' }, { APOLLO_SPEED: 'turbo' }), /APOLLO_SPEED must be one of default, fast/);
  assert.throws(() => loadProvidersConfig({ speed: 'turbo' }, {}), ConfigError);
  assert.equal(loadProvidersConfig(modelsConfigFromFile({ default: 'anthropic/claude-sonnet-5-5', speed: 'fast' }), {}).speed, 'fast');
});

test('batch_actions: default 1, the file key batch_actions, APOLLO_BATCH_ACTIONS over the config, 1 to 4', () => {
  assert.equal(loadProvidersConfig({}, {}).batchActions, 1);
  assert.equal(loadProvidersConfig(modelsConfigFromFile({ batch_actions: 4 }), {}).batchActions, 4);
  assert.equal(loadProvidersConfig(modelsConfigFromFile({ batch_actions: 4 }), { APOLLO_BATCH_ACTIONS: '2' }).batchActions, 2);
  assert.throws(() => modelsConfigFromFile({ batchActions: 4 }), /write batch_actions/);
  assert.throws(() => loadProvidersConfig({ batchActions: 5 }, {}), ConfigError);
  for (const bad of ['0', '5', '2.5', 'four']) {
    assert.throws(() => loadProvidersConfig({}, { APOLLO_BATCH_ACTIONS: bad }), /APOLLO_BATCH_ACTIONS must be a whole number from 1 to 4/);
  }
});

test('a base URL is shown with a path segment that reads like a key masked, and the rest kept', () => {
  for (const [written, shown] of [
    ['https://llm.example.com/proxy/sk-live-4f9a8b7c6d5e4f3a2b1c/v1', 'https://llm.example.com/proxy/***/v1'],
    ['https://gw.example/550e8400-e29b-41d4-a716-446655440000/openai', 'https://gw.example/***/openai'],
    ['https://gw.example/AbCd-eFg1_hIjK-lMn2_oPqR/v1', 'https://gw.example/***/v1'],
    ['https://gw.example/9f86d081884c7d659a2feaa0c55ad015', 'https://gw.example/***'],
  ] as const) assert.equal(shownBaseUrl(written), shown);
  for (const plain of [
    'https://api.openai.com/v1',
    'https://generativelanguage.googleapis.com/v1beta/openai',
    'https://x.openai.azure.com/openai/deployments/gpt-4o-mini-2024-07-18',
    'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project-123456/locations/us-central1/publishers/google',
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
  ]) assert.equal(shownBaseUrl(plain), plain);
});

test('a config error about a base URL holds neither its credentials nor a key in its path', () => {
  const baseUrl = 'https://alice:pa55word@evil.example/proxy/sk-live-4f9a8b7c6d5e4f3a2b1c?key=FAKETOKEN123';
  const cfg = loadProvidersConfig({ default: 'google-vertex/m', providers: { 'google-vertex': { baseUrl } } }, {});
  assert.throws(() => resolveRoleModel('planner', cfg, {}), (err: Error) => {
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /may not send google-vertex credentials to https:\/\/evil\.example\/proxy\/\*\*\*;/);
    assert.doesNotMatch(err.message, /alice|pa55word|FAKETOKEN123|sk-live/);
    return true;
  });
});
