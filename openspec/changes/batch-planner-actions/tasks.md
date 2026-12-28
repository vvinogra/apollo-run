## 1. Agent
- [x] 1.1 `PlannerBatchDecision` (`then`: BatchedAction list), `plannerSchema`, `decisionActions`, `<batching>` prompt section
- [x] 1.2 Flash loop: queue, `nextQueued` (validateTarget, keyboard), drop rules, `batch` / `batch-dropped` events
- [x] 1.3 Unit tests (batch.test.ts, schema limits)

## 2. Config and runner
- [x] 2.1 Models config `batch_actions`, `APOLLO_BATCH_ACTIONS`; runner passes `maxBatch`

## 3. Measure
- [x] 3.1 `benchmarks/batch-actions` workspace and `ab.mjs` (A/B through the MCP server's run_tests)
- [x] 3.2 Run the A/B on an AndroidWorld emulator and record the results (PR 136: rounds 1-4 via run_tests, plus Claude Code via device MCP)
- [ ] 3.3 Decide: keep as opt-in, make default, or drop

The delta specs are already in `openspec/specs/` (the feature shipped as an opt-in). After the decision,
archive with `--skip-specs`, or change the specs with it.

## 4. Host batch: check points in later actions

- [x] 4.1 `act` refuses a point of a later batched action when the element it named before the call is no longer in place (pointRefusal), with tests
- [x] 4.2 Mention it in the `act_on_device` description
- [x] 4.3 Let a later swipe or drag run when its point's scroll container is still in place (emulator check: 4 of 7 stops were repeated swipes)
- [x] 4.4 Let a later swipe run when the element or scroll container under its point is still shown holding it with new bounds (hide_keyboard resizes the root)
