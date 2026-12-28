## Why
Every agent action waits for one planner call (about 6 to 8 s, 3.8 s with `speed: fast`). Filling a form spends one planner turn per field although the planner could see every field on the first screen. Letting one turn give a short run of actions could cut planner calls on form-heavy steps. This change is an experiment: off by default, measured with an A/B through the MCP server before any default changes.

## What Changes
- Models config `batch_actions: 1..4` (default 1), with `APOLLO_BATCH_ACTIONS` over it. Above 1 the planner's reply schema gains `then` with three fixed nullable slots (a bounded length: an open array let a model keep adding items until the call timed out): up to `batch_actions - 1` more actions, only `tap`, `input_text`, `press_key`, `hide_keyboard` and `back`, every target with its element index. The system prompt gains a `<batching>` section.
- The Flash loop performs a later action of a batch without a planner turn only when the action before it went through and, unless it was a tap, changed the screen, the app under test is in front, the guard has not tripped, and each of its targets is still on screen as the planning turn's Elements showed it (validateTarget: in place, or moved when it was unique) with its point above the keyboard. Otherwise the rest is dropped (a `batch-dropped` event and a history note, no action counted) and the planner gets a turn. The policy is checked on every action of a batch before any runs.
- `benchmarks/batch-actions`: six form tests on AndroidWorld's apps and `ab.mjs`, which runs both arms through the MCP server's `run_tests`.

## Impact
- `packages/agent` (planner schema and prompt, flash loop, `nextQueued`, events `batch` and `batch-dropped`), `packages/providers` (config), `packages/runner` (passes `maxBatch`).
- Spec: `agent-loop`, new requirement "Batched actions".
