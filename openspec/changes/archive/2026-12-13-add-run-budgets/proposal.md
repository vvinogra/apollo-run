## Why

Time and money must be bounded: an LLM call without a timeout or an agent with unlimited turns can run forever.

## What Changes

- Budgets per call, step, test and run (time, actions, dollars), set in config and per test
- Abort cascades through agent, router and driver
- Report shows spend against budget

## Out of scope

Org-wide spend limits.

## Capabilities

### New Capabilities

- `run-budgets`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
