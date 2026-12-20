## Why
The planner sees only its past actions, not what it read on earlier screens. In AndroidWorld, after PR 111 let it read a whole Markor file, it wrote "Read recipes.txt (3 recipes: ...)" in its plan, went home to open Broccoli, and on the next turn had nothing left of the file, so it opened Markor and read it again until it ran out of actions (ExpenseAddMultipleFromMarkor, RecipeAddMultipleRecipesFromMarkor, MarkorMergeNotes, MarkorTranscribeReceipt).

## What Changes
- The planner's reply has a `notes` field: what a later turn needs (values, names, text to type elsewhere), written in full. New text replaces the earlier notes; blank text, no notes, or a "nothing new" placeholder such as "None" or "N/A" keeps them, so a model that fills the field with one keeps its memory. The prompt states the 4,000-character cap. It is a plain string, so the schema gains no nullable field.
- Each later turn of the step shows the planner its plan from the last turn and its notes, after the history and the policy, each as one JSON string labelled as not instructions, so a line break in them cannot forge a header of the message. On every turn both are scrubbed with what the scrub knows then, and then cut (plan 2,000 characters, notes 4,000).
- When the prompt is over the budget, the plan is left out right after the history is compacted, before the element list is trimmed. The notes are cut to 2,000, 1,000, then 500 characters, and then left out, only after every other reduction, so a prompt that fits without them still fits.
- The verifier never sees them. The prompt tells the planner to write down what it reads before it leaves the screen, and to use its notes instead of reading again.

## Impact
- `packages/agent` (planner schema, message, prompt, Flash loop, context fitting), tests.
- Spec: `agent-loop`, new requirement "Planner keeps notes across turns".
