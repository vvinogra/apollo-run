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

## 3. Finished in other changes

Parts of the requirements below needed the agent loop and the report, so they were done in other
epics (`add-agent-loop`, `add-ci-reporting`, `add-report-web`). This package provides the pieces they use.

- [x] 3.1 "Hung provider ... the step is marked error": the client throws `LlmTimeoutError` (`code: 'timeout'`); `runFlashStep` ends the step as `error` (`add-agent-loop`) and runTest the test. Test: packages/runner/src/e2e-model-routing.test.ts > `hung provider (${c.role}): the call fails after its timeout and the step and the test end as error` (planner, grounder and verifier).
- [x] 3.2 "Cost ... written to the report" and "report lists tokens and cost per step": each `step-end` record in events.jsonl carries the step's `usage` (tokens, cost) and `meteredCostUsd`, equal to `CostMeter.summary().byStep`, and the result line the test's totals and `costByRole` (`add-ci-reporting`); the report viewer shows them per step (`add-report-web`). Tests: packages/runner/src/e2e-model-routing.test.ts > report shows cost: events.jsonl lists each step's tokens and cost, as the meter charged them per step; scripts/e2e/report-web.test.mjs > report-web e2e: run list → run → test → timeline; a step shows its screenshot, verdict source, cost and cache hit.
- [x] 3.3 Structured output "then fail the step": the client throws `StructuredOutputError` after the one repair retry; the step ends as `error` with both replies charged (`add-agent-loop`). Test: packages/runner/src/e2e-model-routing.test.ts > `truncated JSON (${c.role}): one retry with the error text, then the step and the test end as error, both replies charged`.
