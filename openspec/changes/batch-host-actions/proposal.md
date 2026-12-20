## Why
In host mode the calling agent spends one of its own model turns on every `act`, typically 5 to 15 s, even for steps it would not look at in between, such as filling a form field by field and then submitting. Each `act` also observes the screen afresh before acting.

## What Changes
- `act` takes `actions` (1 to 10) as an alternative to `action`. The actions run in order in one call. The placeholder and policy checks run on every action first, and one refused there refuses the call. The first action is judged on a fresh observation; each later one on the stable observation after the one before it, with its indices looked up in the observation the agent named them from. A refused action or a device error stops the batch: `error` names the action and `completed` counts those that ran through. The call's time limit grows by 20 s per extra action.
- `act` returns `timings` (observe, perform, settle ms).
- Docs (`docs/mcp.md`) and the `apollo-reproduce-bug` skill say when to batch.

## Impact
- `packages/mcp` (`host.ts` act split into a batch loop and `#actOne`, `tools/host.ts` schema), tests, docs, skill.
- Spec: `mcp-server`, new requirement "Batched host actions".
