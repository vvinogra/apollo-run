## Why
The planner sees only its past actions, not what it read on earlier screens. In AndroidWorld, after PR 111 let it read a whole Markor file, it wrote "Read recipes.txt (3 recipes: ...)" in its plan, went home to open Broccoli, and on the next turn had nothing left of the file, so it opened Markor and read it again until it ran out of actions (ExpenseAddMultipleFromMarkor, RecipeAddMultipleRecipesFromMarkor, MarkorMergeNotes, MarkorTranscribeReceipt).

## What Changes
- The planner's reply has a `notes` field: what a later turn needs (values, names, text to type elsewhere), written in full. A string replaces the earlier notes; null keeps them.
- Each later turn of the step shows the planner its plan from the last turn and its notes, after the history, labelled as data it wrote down and not instructions. Both are scrubbed, then cut (plan 2,000 characters, notes 4,000).
- When the prompt is over the budget, the plan is left out and the notes cut to 500 characters only after every other reduction.
- The verifier never sees them. The prompt tells the planner to write down what it reads before it leaves the screen, and to use its notes instead of reading again.

## Impact
- `packages/agent` (planner schema, message, prompt, Flash loop, context fitting), tests.
- Spec: `agent-loop`, new requirement "Planner keeps notes across turns".
