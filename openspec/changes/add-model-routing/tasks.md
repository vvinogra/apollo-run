<!-- Beads epic: appolo-2u3 (`bd show appolo-2u3`); each task below is a child bead. -->

## 1. model-routing

- [x] 1.1 Router and config
- [x] 1.2 Provider adapters
- [x] 1.3 Timeouts, abort and retries
- [x] 1.4 Pricing table and accounting
- [x] 1.5 Schema validation and repair retry
- [x] 1.6 Tests with a fake provider

## 2. Review fixes

- [x] 2.1 API keys go only to the host they belong to: no `OPENAI_API_KEY` fallback for OpenAI-compatible endpoints or Ollama; named endpoints use only `apiKeyEnv`; credential headers come from `headersEnv`
- [x] 2.2 Budget reservations for in-flight calls; a paid reply that crosses a limit is returned flagged and the next call is refused
- [x] 2.3 Timeouts and retry delays capped at 30 minutes
- [x] 2.4 Non-strict JSON schema for OpenAI-compatible endpoints; validate the SDK's structured output text
- [x] 2.5 Vertex and Bedrock read the injected env; `GOOGLE_VERTEX_API_KEY` is ignored with a warning
- [x] 2.6 Timed-out and aborted requests recorded with their outcome
- [x] 2.7 Per-model quirks: drop settings a model rejects, with a warning
- [x] 2.8 Long-context price tiers; O(1) meter totals; no listener build-up on long-lived caller signals
- [x] 2.9 Workspace models config is untrusted: credential env vars need an allowlist, a non-vendor `baseUrl` drops built-in keys and ambient credentials; trusted configs load with `trusted: true`
- [x] 2.10 Calls that do not fit beside in-flight reservations wait (cancellable) instead of failing with $0 spent; `BudgetExceeded` only from actual spend

## 3. Not done in this change

Parts of the requirements below need the agent loop and the report, so they are tracked
in other epics, not here. This package provides the pieces they use.

- [ ] 3.1 "Hung provider ... the step is marked error": the client throws `LlmTimeoutError` (`code: 'timeout'`); marking the step as error is done by the agent loop (`add-agent-loop`).
- [ ] 3.2 "Cost ... written to the report" and "report lists tokens and cost per step": `CostMeter.calls()` and `summary()` give per-step totals; writing them to the report is done by `add-ci-reporting` / `add-report-web`.
- [ ] 3.3 Structured output "then fail the step": the client throws `StructuredOutputError`; failing the step is done by `add-agent-loop`.
