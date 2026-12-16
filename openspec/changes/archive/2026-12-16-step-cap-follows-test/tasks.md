## 1. Per-step limit follows the test's max_actions
- [x] 1.1 `resolveTestBudget`: without a run default, a one-step test's per-step limit is max(built-in, its capped `max_actions` total), then clamped by the cap
- [x] 1.2 Tests: budget precedence cases (one step, two steps, setup counted, caps); a one-step test with `max_actions: 40` takes 30 actions and passes; a two-step test keeps 25 per step
