## Why
The planner call is about half of each agent action (4 to 10 s with the default model at its default thinking effort). Many users would trade a little accuracy for quicker runs, but setting effort and models per role by hand is fiddly.

## What Changes
- Models config `speed: default | fast` (default `default`), and `APOLLO_SPEED` over it. With `fast`, every role that sets no `reasoning_effort` gets `low`. When the default model is an Anthropic one, a grounder that names no model gets `anthropic/claude-haiku-5-5`. A role's own settings always win.
- Docs: how-it-works models section and env table.

## Impact
- `packages/providers` (`config.ts`: `speed`, `SPEEDS`, `SPEED_PRESETS`, `withSpeed`), tests, docs.
- Spec: `model-routing`, new requirement "Speed preset".
