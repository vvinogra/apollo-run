## Why
Typing into a field costs two of apollo's actions, the tap that focuses the field and the typing, while AndroidWorld's own agents (M3A, T3A) count typing into an element as one step. In the AndroidWorld tasks apollo still fails for running out of actions, those taps alone cost 42 actions in 7 tasks. The user chose (2026-12-20) to count tapping a field and typing into it as one action.

## What Changes
- Typing right after a single tap in the same step counts with that tap: `input_text` with a target (tap, then type) costs one action, as does a `tap` intent followed by `input_text` with no target. A repeated tap still counts once per tap, and typing after anything else still counts. The live Flash loop and replay count the same way (`actionCost`, `actionsCost`). When replay misses right after a cached tap, the live loop starts its count afresh, so that tap and the live typing cost two. The planner may still type after a tap that used the step's last action.
- Docs: how-it-works budget section, the spec package README's `max_actions` comment, the AndroidWorld README.

## Impact
- `packages/agent` (`progress.ts`, Flash loop), `packages/runner` (replayer), tests, docs.
- Spec: `run-budgets`, new requirement "Typing after a tap counts with the tap".
