## Why

Neither source bounds time or money: finalrun has no timeouts on LLM calls, artemis Flash runs unlimited turns by default.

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
