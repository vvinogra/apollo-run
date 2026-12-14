## Why

Both sources tie themselves to vendors: finalrun cannot use custom endpoints (#147), artemis hardcodes Gemini in ~15 places (#95, #138, #157, #227). Every LLM call must be routed, bounded and priced.

## What Changes

- `ModelRouter` with a model per role (planner, grounder, verifier, summarizer)
- Providers: Anthropic, OpenAI, any OpenAI-compatible base URL, Google, Vertex, Bedrock, Ollama
- Timeouts and AbortSignal on every call; retries with backoff on transient errors
- Token and dollar accounting with prompt caching where the provider supports it
- Structured output validated by one Zod schema per call on every provider

## Out of scope

Fine-tuning, hosted model gateway.

## Capabilities

### New Capabilities

- `model-routing`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
