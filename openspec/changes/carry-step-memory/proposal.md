## Why
Every action step runs as its own goal: it sees neither the steps before it nor anything noted in them. A test written as a sequence ("open the event and remember its title", later "verify the first card shows that title") cannot pass, and `remember:` steps only cover a value that one selector matches.

## What Changes
- Each action and teardown step is told the text of the action and device steps of the attempt that ran before it, and the notes their planners ended with. The planner gets them, and in `pro` the verifier.
- `StepResult.notes`: the planner's notes when a step ends.
- The context budget leaves the earlier steps' text out before it cuts the current step's notes, and cuts the earlier notes last.
- The replay cache does not store a step that passes notes on to a later step: a replay makes no model call and would write none.
- Docs and the test-writing skill say how to refer to earlier steps.

## Impact
- `packages/agent` (planner, context, flash, verifier, both prompts), `packages/runner` (run-test).
- Prompts of every test with more than one step grow by the earlier steps (at most 6,000 characters of steps and 4,000 of notes).
- Spec: `agent-loop` (new requirement "Later steps know the earlier ones", "Planner keeps notes across turns" changed), `replay-cache` (new requirement).
