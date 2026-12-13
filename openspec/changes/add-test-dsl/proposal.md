## Why

Tests are YAML files that people and agents can write. finalrun has a thin format (no tags, params, sub-flows, hooks, retries, timeouts, platform filters); artemis has none at all (free-text goals only).

## What Changes

- YAML schema in `@appolo/spec` with name, tags, platforms, params, timeout_s, max_cost_usd, retries, setup, steps, expected_state, teardown
- Steps are natural language, `assert:` blocks or `flow:` calls to reusable sub-flows
- Env files hold app ids, variables and `${ENV}` secrets; secrets reach the agent as placeholders only
- Suites select tests by glob and tag

## Out of scope

Web testing (finalrun #55); multi-device tests (separate change later).

## Capabilities

### New Capabilities

- `test-dsl`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
