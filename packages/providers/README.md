# @apollo-run/providers

Provider-neutral model routing for apollo-run. Every LLM call in the project goes
through `LlmClient`: it picks the model for a role, bounds the call with a timeout
and the caller's `AbortSignal`, retries transient errors, validates structured output
with Zod on every provider, prices the call and charges it to a `CostMeter`.

This is the only package that imports vendor SDKs (the Vercel AI SDK `ai` and
`@ai-sdk/*`). Other packages ask for a role (`planner`, `grounder`, `verifier`,
`summarizer`) and never name a vendor; a test enforces that.

Requirements: `openspec/specs/model-routing/spec.md`.

## Providers

Model ids are `provider/model`. The model part may contain slashes.

| Provider id | Client | Auth |
| --- | --- | --- |
| `anthropic/claude-sonnet-5-5` | Anthropic Messages API | `ANTHROPIC_API_KEY`; `ANTHROPIC_BASE_URL` for a proxy |
| `openai/gpt-5` | OpenAI Responses API, or Chat Completions when a base URL is set | `OPENAI_API_KEY`; `OPENAI_BASE_URL` (a proxy in front of OpenAI: `OPENAI_API_KEY` is sent to it) |
| `openai-compatible/<model>` | Chat Completions on any base URL (Azure, vLLM, LiteLLM, OpenRouter, Bedrock proxies) | `OPENAI_COMPATIBLE_API_KEY` only (optional; `OPENAI_API_KEY` is never sent here); base URL from config or `OPENAI_BASE_URL` |
| `ollama/llama3.2-vision` | Ollama's OpenAI-compatible endpoint | none; `OLLAMA_BASE_URL` (default `http://localhost:11434/v1`) |
| `google/gemini-2.5-flash` | Gemini API | `GOOGLE_GENERATIVE_AI_API_KEY` or `GEMINI_API_KEY` |
| `google-vertex/gemini-2.5-pro`, `google-vertex/claude-sonnet-5-5` | Vertex AI (Gemini, or Claude on Vertex) | Application Default Credentials (`gcloud auth application-default login`, `GOOGLE_APPLICATION_CREDENTIALS`, or the metadata server). Never an API key: `GOOGLE_VERTEX_API_KEY` is ignored with a warning. Project and location from config or `GOOGLE_VERTEX_PROJECT` / `GOOGLE_VERTEX_LOCATION` |
| `amazon-bedrock/us.anthropic.claude-sonnet-5-5-v1:0` | Bedrock Converse | `AWS_REGION` plus `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`[/`AWS_SESSION_TOKEN`] or `AWS_BEARER_TOKEN_BEDROCK` |
| `<name>/<model>` | Any named endpoint declared under `models.providers.<name>` with a `type` | `api_key_env` only: a named endpoint never falls back to `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or any other built-in key |

## Config

The `models:` section of `apollo.config.yaml` is validated by the exported Zod
schema `ProvidersConfig`. API keys never go in the file; `api_key_env` names the env
var that holds one. Credential headers (`Authorization`, `Proxy-Authorization`,
`api-key`, `x-api-key`) are rejected under `headers`; put them under `headers_env`,
which maps a header name to the env var holding its value. Timeouts and retry
delays are capped at 30 minutes (`MAX_TIMEOUT_MS`).

```yaml
models:
  default: anthropic/claude-sonnet-5-5   # any role without its own model
  speed: default                          # or fast (below)
  batch_actions: 1                        # experimental: 1 to 4 (below)
  timeout_ms: 60000                       # per request, including transient retries
  roles:
    planner:   { model: anthropic/claude-opus-5-5, reasoning_effort: medium, timeout_ms: 120000 }
    grounder:  { model: google/gemini-2.5-flash, reasoning_effort: low, timeout_ms: 30000, max_output_tokens: 2048 }
    verifier:  { reasoning_effort: high }
  providers:
    anthropic: { prompt_cache: true, json_tool: true }
    google-vertex: { project: my-gcp-project, location: global }
    openrouter:
      type: openai-compatible
      base_url: https://openrouter.ai/api/v1
      api_key_env: OPENROUTER_API_KEY
      headers: { X-Title: apollo-run }
      headers_env: { X-Gateway-Token: OPENROUTER_GATEWAY_TOKEN }   # value read from the env
    azure:
      type: openai
      base_url: https://my-resource.openai.azure.com/openai/v1
      api_key_env: AZURE_OPENAI_API_KEY
  pricing:                               # USD per 1M tokens; overrides the built-in table
    openrouter/anthropic/claude-sonnet-5-5: { input: 2, output: 10, cached_input: 0.1 }
  retry: { max_attempts: 3, base_delay_ms: 500, max_delay_ms: 10000 }
```

### Speed, batched actions and structured replies

- `speed: default | fast`, or `APOLLO_SPEED` over it. With `fast`, a role that sets no
  `reasoning_effort` gets `low`, and when the default model is an Anthropic one, a grounder that
  names no model gets `anthropic/claude-haiku-5-5`. A role's own settings always win. `default`
  changes nothing.
- `batch_actions: 1` to `4`, or `APOLLO_BATCH_ACTIONS` over it (default 1). Experimental: the most
  actions one planner turn may give. Which actions may follow the first, and when the rest are
  dropped: [how-it-works.md](../../docs/how-it-works.md#4-models).
- `providers.<name>.json_tool` (Anthropic only, default true). Without native structured output
  (the default on Anthropic), a structured reply is asked for as the input of one tool, `reply`,
  and a plain JSON reply is still accepted. `false` sends no tool: the schema goes in the system
  prompt only.

### Trust: which credentials a config may reach

The workspace `apollo.config.yaml` arrives through pull requests, like test specs,
so it is **untrusted** by default. An untrusted `models:` config:

- may name an env var in `api_key_env` or `headers_env` only if that name is
  allowlisted by a trusted source: `APOLLO_TRUSTED_CREDENTIAL_ENVS` (comma-separated,
  e.g. `APOLLO_TRUSTED_CREDENTIAL_ENVS=OPENROUTER_API_KEY,MY_GATEWAY_KEY`) or the
  `trustedCredentialEnvs` load option. Anything else is a `ConfigError`, so a PR
  cannot send `GITHUB_TOKEN` or another provider's key to a host it picks;
- loses the built-in key fallbacks (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
  `GOOGLE_GENERATIVE_AI_API_KEY`, `OLLAMA_API_KEY`, ...) when it sets a built-in
  provider's `base_url` to anything but the vendor's own endpoint
  (`ModelRef.ambientCredentials` is then `false`);
- may not set `base_url` for `google-vertex` or `amazon-bedrock` at all, since
  those authenticate with ambient credentials (ADC, AWS keys).

A message shows a base URL without its user, password, query and fragment, and with `***` for a
path segment that reads like a key (a UUID, or a long run of letters and digits).

Base URLs from the environment (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`,
`OLLAMA_BASE_URL`, `AWS_ENDPOINT_URL*`) are trusted. A config from a trusted source,
such as the user's own `~/.config/apollo/config.yaml` or CLI flags, is loaded with
`loadProvidersConfig(raw, env, { trusted: true })` (or `new LlmClient({ config, trust:
{ trusted: true } })`) and everything it names is honoured. Never load the
workspace file as trusted.

Env overrides: `APOLLO_MODEL` (default model), `APOLLO_MODEL_PLANNER`,
`APOLLO_MODEL_GROUNDER`, `APOLLO_MODEL_VERIFIER`, `APOLLO_MODEL_SUMMARIZER`,
`APOLLO_LLM_TIMEOUT_MS`, `APOLLO_SPEED`, `APOLLO_BATCH_ACTIONS`.

`reasoning_effort` is one of `none | minimal | low | medium | high | xhigh | max` and
is passed through the AI SDK's portable `reasoning` option; providers that do not
support it ignore it with a warning. Settings a model rejects with HTTP 400 are
dropped with a warning instead of being sent (`modelQuirks`): `reasoning_effort: none`
on Claude Opus 5.5, Sonnet 5.5 and Fable/Mythos 5.x (thinking cannot be disabled;
use `low`), and `temperature` on Claude models from Opus 4.7 on.

## Calling a model

```ts
import { createLlmClient, CostMeter } from '@apollo-run/providers';
import { z } from 'zod';

const meter = new CostMeter({ run: { usd: 5 }, perTest: { usd: 0.5 } });
const llm = createLlmClient({ config: apolloConfig.models, meter });

const Action = z.object({ act: z.enum(['tap', 'type', 'done']), x: z.number(), y: z.number() });
const { value, usage } = await llm.generateStructured({
  role: 'grounder',
  schema: Action,
  system: GROUNDER_RULES,                         // cached where the provider supports it
  messages: [{ role: 'user', content: [{ type: 'text', text: goal }, { type: 'image', image: pngBytes, mediaType: 'image/png' }] }],
  signal: testAbortSignal,
  testId: 'login', step: '3',
});
```

`generateText` takes the same options without `schema`.

### What every call does

- **Timeout and abort.** Each model request gets one deadline (`timeout_ms` of the
  role, or the per-call override) that covers its transient retries. The deadline is
  combined with the caller's `signal`. The call settles when either fires, even if
  the provider ignores the signal. A request that times out is tried once more with a
  fresh deadline (within `retry.max_attempts`; a timeout while waiting out a backoff is
  final), so a call can take up to twice its timeout. Errors: `LlmTimeoutError`
  (`code: 'timeout'`) and `LlmAbortedError` (`code: 'aborted'`, `name: 'AbortError'`).
  An aborted call is never retried.
- **Retries.** 408, 409, 425, 429, 5xx and network errors are retried with
  full-jitter exponential backoff (honouring `Retry-After`), up to
  `retry.max_attempts`. Other errors fail at once. The SDK's own retries are off.
  The final error is `LlmProviderError` (`code: 'provider'`, `statusCode`, `attempts`).
- **Empty replies.** A reply with no text that the token limit or a content filter
  did not cause is requested again, up to `retry.max_attempts`. Each empty reply is
  charged and recorded; structured output's repair retry is kept for wrong replies.
- **Structured output on every provider.** The Zod schema is turned into a JSON
  Schema that every provider accepts: `propertyNames` (emitted for `z.record`,
  rejected by Anthropic) and other unsupported keywords are
  removed. Providers with native JSON-schema mode use it. OpenAI-compatible and
  Ollama endpoints also get the schema in the system prompt. The reply is always
  parsed (the SDK's structured output text when the provider marks one, else the
  bare, fenced, or embedded JSON in the reply) and validated with the original Zod schema.
  An invalid or truncated reply gets exactly one repair request that contains the
  validation error text (and a note when the reply hit the token limit). If that
  also fails, `StructuredOutputError` (`code: 'invalid-output'`) is thrown and the
  step fails.
- **Prompt caching.** The system prompt and any message with `cache: true` are marked
  as cache breakpoints: Anthropic `cacheControl` (also Claude on Vertex) and Bedrock
  `cachePoint`. OpenAI and Gemini cache automatically. Turn it off per provider with
  `prompt_cache: false`.
- **Cost.** Usage (input, output, cache read, cache write tokens) is priced from
  `DEFAULT_PRICING` or `models.pricing`, and recorded in the `CostMeter` with role,
  model, test id, step, attempt and duration. A request cut off by its timeout or
  the caller's abort is recorded with `outcome: 'timeout' | 'aborted'` and zero
  usage (the provider reports none). Ollama calls cost 0. Unknown models
  cost 0 and are counted in `summary().unpricedCalls`, so the report can flag them.

## Budgets and reports

`CostMeter` holds every call for a run. Before each request `LlmClient` reserves the
call's estimated cost (input estimated from the prompt, plus `max_output_tokens`, or
1024 output tokens when unset) with `await reserve(testId, estimate, signal)`. A call
is refused with `BudgetExceeded` (`scope: 'test' | 'run'`) only once actual spend
reaches a limit. When spend plus the reservations of other in-flight calls plus its
own estimate would pass the limit, the call waits (in order, cancelled by its
`AbortSignal` with `LlmAbortedError`) until those calls settle, then is admitted or
refused based on what they actually spent; a call with nothing else in flight is
admitted until the limit is reached. `tryReserve()` is the non-waiting form (returns
`undefined` when the call does not fit yet). This keeps parallel calls from all
starting against the same remaining budget; overspend is
bounded by how far the estimate is off. When a reply takes the test or run past its
limit it was already paid for, so it is still returned, with `result.budgetExceeded`
set; the next call is refused before spending. `charge()` (for usage made outside the
client) records a call and throws `BudgetExceeded` when it crosses a limit. The runner sets limits with `setRunLimits`,
`setDefaultTestLimits` and `setTestLimits`.

For reports: `meter.calls(testId)` lists each call (tokens, cost, role, model, step),
and `meter.summary(testId)` totals them by role, step and model.

## Testing

Pass `modelFactory` to `LlmClient` to swap in a fake model. `src/test-support/fake.ts`
wraps the AI SDK's `MockLanguageModelV4` with scripted replies, errors and hangs.
The adapter tests run the real vendor clients against a local HTTP server, so they
need no keys and no network.
