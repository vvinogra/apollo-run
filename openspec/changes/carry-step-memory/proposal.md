## Why
Every action step runs as its own goal: it sees neither the steps before it nor anything noted in them. A test written as a sequence ("open the event and remember its title", later "verify the first card shows that title") cannot pass, and `remember:` steps only cover a value that one selector matches.

## What Changes
- Each action and teardown step is told what the action and device steps of the attempt that ran before it were asked to do (remembered values filled in), and what their planners kept for later. The planner gets them, and in `pro` the verifier.
- A new planner reply field, `keep`, and `StepResult.keep`: the values the Goal asks to remember, and names of items picked that the Goal does not name. The planner's `notes` stay within their step.
- The context budget leaves the earlier steps' text out before it cuts the current step's notes, and cuts the kept values last.
- The replay cache neither stores nor looks up a step that keeps a value or is given one: a replay makes no model call, so it would keep nothing and could not use what was kept.
- Docs and the test-writing skill say how to refer to earlier steps.

## Impact
- `packages/agent` (planner, context, flash, verifier, both prompts), `packages/runner` (run-test).
- Every planner reply has one more field.
- Prompts of every test with more than one step grow by the earlier steps (at most 6,000 characters of steps and 4,000 of kept values).
- Replay cache: steps from the first kept value on run live on every run.
- Spec: `agent-loop` (new requirements), `replay-cache` (new requirement).
