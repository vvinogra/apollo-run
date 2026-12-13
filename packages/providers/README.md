# @appolo/providers

Provider-neutral model routing for appolo-run. Every LLM call in the project goes
through `LlmClient`: it picks the model for a role, bounds the call with a timeout
and the caller's `AbortSignal`, retries transient errors, validates structured output
with Zod on every provider, prices the call and charges it to a `CostMeter`.

This is the only package that imports vendor SDKs (the Vercel AI SDK `ai` and
`@ai-sdk/*`). Other packages ask for a role (`planner`, `grounder`, `verifier`,
`summarizer`) and never name a vendor; a test enforces that.

Requirements: `openspec/changes/add-model-routing/specs/model-routing/spec.md`.

## Providers

Model ids are `provider/model`. The model part may contain slashes.

| Provider id | Client | Auth |
| --- | --- | --- |
| `anthropic/claude-sonnet-5-5` | Anthropic Messages API | `ANTHROPIC_API_KEY`; `ANTHROPIC_BASE_URL` for a proxy |
| `openai/gpt-5` | OpenAI Responses API, or Chat Completions when a base URL is set | `OPENAI_API_KEY`; `OPENAI_BASE_URL` |
| `openai-compatible/<model>` | Chat Completions on any base URL (Azure, vLLM, LiteLLM, OpenRouter, Bedrock proxies) | `OPENAI_COMPATIBLE_API_KEY` or `OPENAI_API_KEY` (optional); base URL from config or `OPENAI_BASE_URL` |
| `ollama/llama3.2-vision` | Ollama's OpenAI-compatible endpoint | none; `OLLAMA_BASE_URL` (default `http://localhost:11434/v1`) |
| `google/gemini-2.5-flash` | Gemini API | `GOOGLE_GENERATIVE_AI_API_KEY` or `GEMINI_API_KEY` |
| `google-vertex/gemini-2.5-pro`, `google-vertex/claude-sonnet-5-5` | Vertex AI (Gemini, or Claude on Vertex) | Application Default Credentials (`gcloud auth application-default login`, `GOOGLE_APPLICATION_CREDENTIALS`, or the metadata server). Never an API key. Project and location from config or `GOOGLE_VERTEX_PROJECT` / `GOOGLE_VERTEX_LOCATION` |
| `amazon-bedrock/us.anthropic.claude-sonnet-5-5-v1:0` | Bedrock Converse | `AWS_REGION` plus `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`[/`AWS_SESSION_TOKEN`] or `AWS_BEARER_TOKEN_BEDROCK` |
| `<name>/<model>` | Any named endpoint declared under `models.providers.<name>` with a `type` | `apiKeyEnv` |

## Config

The `models:` section of `appolo.config.yaml` is validated by the exported Zod
schema `ProvidersConfig`. API keys never go in the file; `apiKeyEnv` names the env
var that holds one.

```yaml
models:
  default: anthropic/claude-sonnet-5-5   # any role without its own model
  timeoutMs: 60000                       # per request, including transient retries
  roles:
    planner:   { model: anthropic/claude-opus-5-5, reasoningEffort: medium, timeoutMs: 120000 }
    grounder:  { model: google/gemini-2.5-flash, reasoningEffort: low, timeoutMs: 30000, maxOutputTokens: 2048 }
    verifier:  { reasoningEffort: high }
  providers:
    anthropic: { promptCache: true }
    google-vertex: { project: my-gcp-project, location: global }
    openrouter:
      type: openai-compatible
      baseUrl: https://openrouter.ai/api/v1
      apiKeyEnv: OPENROUTER_API_KEY
      headers: { X-Title: appolo-run }
    azure:
      type: openai
      baseUrl: https://my-resource.openai.azure.com/openai/v1
      apiKeyEnv: AZURE_OPENAI_API_KEY
  pricing:                               # USD per 1M tokens; overrides the built-in table
    openrouter/anthropic/claude-sonnet-5-5: { input: 2, output: 10, cachedInput: 0.1 }
  retry: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 10000 }
```

Env overrides: `APPOLO_MODEL` (default model), `APPOLO_MODEL_PLANNER`,
`APPOLO_MODEL_GROUNDER`, `APPOLO_MODEL_VERIFIER`, `APPOLO_MODEL_SUMMARIZER`,
`APPOLO_LLM_TIMEOUT_MS`.

`reasoningEffort` is one of `none | minimal | low | medium | high | xhigh | max` and
is passed through the AI SDK's portable `reasoning` option; providers that do not
support it ignore it with a warning.

## Calling a model

```ts
import { createLlmClient, CostMeter } from '@appolo/providers';
import { z } from 'zod';

const meter = new CostMeter({ run: { usd: 5 }, perTest: { usd: 0.5 } });
const llm = createLlmClient({ config: appoloConfig.models, meter });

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

- **Timeout and abort.** Each model request gets one deadline (`timeoutMs` of the
  role, or the per-call override) that covers its transient retries. The deadline is
  combined with the caller's `signal`. The call settles when either fires, even if
  the provider ignores the signal. Errors: `LlmTimeoutError` (`code: 'timeout'`) and
  `LlmAbortedError` (`code: 'aborted'`, `name: 'AbortError'`).
- **Retries.** 408, 409, 425, 429, 5xx and network errors are retried with
  full-jitter exponential backoff (honouring `Retry-After`), up to
  `retry.maxAttempts`. Other errors fail at once. The SDK's own retries are off.
  The final error is `LlmProviderError` (`code: 'provider'`, `statusCode`, `attempts`).
- **Structured output on every provider.** The Zod schema is turned into a JSON
  Schema that every provider accepts: `propertyNames` (emitted for `z.record`,
  rejected by Anthropic, finalrun #100/#146) and other unsupported keywords are
  removed. Providers with native JSON-schema mode use it. OpenAI-compatible and
  Ollama endpoints also get the schema in the system prompt. The reply is always
  parsed (bare, fenced, or embedded JSON) and validated with the original Zod schema.
  An invalid or truncated reply gets exactly one repair request that contains the
  validation error text (and a note when the reply hit the token limit). If that
  also fails, `StructuredOutputError` (`code: 'invalid-output'`) is thrown and the
  step fails. Fixes finalrun #25/#82/#87, where only Anthropic had schema output.
- **Prompt caching.** The system prompt and any message with `cache: true` are marked
  as cache breakpoints: Anthropic `cacheControl` (also Claude on Vertex) and Bedrock
  `cachePoint`. OpenAI and Gemini cache automatically. Turn it off per provider with
  `promptCache: false`.
- **Cost.** Usage (input, output, cache read, cache write tokens) is priced from
  `DEFAULT_PRICING` or `models.pricing`, and recorded in the `CostMeter` with role,
  model, test id, step, attempt and duration. Ollama calls cost 0. Unknown models
  cost 0 and are counted in `summary().unpricedCalls`, so the report can flag them.

## Budgets and reports

`CostMeter` holds every call for a run. `charge()` records the call, then throws
`BudgetExceeded` (`scope: 'test' | 'run'`) if the call took the test or the run past
its dollar or token limit. Before each request, `check()` refuses to start a new one
once a limit is reached. The runner sets limits with `setRunLimits`,
`setDefaultTestLimits` and `setTestLimits`.

For reports: `meter.calls(testId)` lists each call (tokens, cost, role, model, step),
and `meter.summary(testId)` totals them by role, step and model.

## Testing

Pass `modelFactory` to `LlmClient` to swap in a fake model. `src/test-support/fake.ts`
wraps the AI SDK's `MockLanguageModelV4` with scripted replies, errors and hangs.
The adapter tests run the real vendor clients against a local HTTP server, so they
need no keys and no network.
