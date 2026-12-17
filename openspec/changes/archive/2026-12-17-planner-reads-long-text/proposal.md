## Why
The planner's element list cut every text to 80 characters. In AndroidWorld, a Markor file of 4,600 characters reached the planner as its first line, so the agent tried to read it by scrolling, got stuck, and failed tasks that copy data from a file (ExpenseAddMultipleFromMarkor, RecipeAddMultipleRecipesFromMarkor2). The whole text was already in the hierarchy.

## What Changes
- The planner sees an editable field's text (a text box, or an editor holding a note or file) up to 4,000 characters, line breaks kept as `\n` inside the quoted value. Other text keeps the 80-character cut.
- The limit is never more than a third of the list's character budget, so trimming the list for the context budget trims it too; a text that doesn't fit what is left is cut shorter instead of dropping the field. The verifier sees the same whole text on the screens it judges, so a note the planner read can be checked. The grounder keeps 80 characters.
- The planner prompt says to read a long note or file from the list instead of scrolling it.

## Impact
- `packages/agent` (observation formatting, planner prompt), tests.
- Spec: `agent-loop`, new requirement "Planner reads long editable text".
