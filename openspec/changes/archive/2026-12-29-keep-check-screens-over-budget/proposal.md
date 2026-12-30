## Why

When a check's prompt is over the token budget, its planner loses the screenshot of the screen the
last action ended on and that of the newest screen seen while waiting in the first cut, if the end
screen differs only in what is drawn. On canvas screens the screen from before the action is not sent
with the end screen, and after a step that only waited the check's own first wait has no screenshot
of its own.

## What Changes

- The first budget cut drops only the screenshots that are there to compare: those of pixel-only wait
  screens and the one from before the action. The end screen and the newest wait screen keep theirs
  until the step that drops them for a screen with changed elements.
- An action that changed no element is judged by the elements alone, so a canvas screen gets the
  screenshot from before as well.
- After a step that only waited, the screen after the check's own first wait keeps its screenshot.
  Over the budget it goes first of the screenshots that are not only there to compare.

## Capabilities

### Modified Capabilities

- `agent-loop`: which screenshots a check keeps over the prompt budget, and the two cases above.

## Impact

`packages/agent`: `flash.ts`, `context.ts`, `planner.ts`, `verifier.ts`, `prompts/verifier.md`. A
check after a step that only waited may send one screenshot more, and a check of an action on a canvas
screen one more.
