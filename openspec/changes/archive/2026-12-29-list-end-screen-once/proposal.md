## Why

When the last action, or a check's first wait, changes only what is drawn, the check is listed the
same elements twice: for the screen before and for the screen it ended on. On a dense screen the
repeat takes the prompt room of one or more screenshots.

## What Changes

- The second list is replaced by a note that it is the same as the one before. Screenshots are kept
  as before.

## Capabilities

### Modified Capabilities

- `agent-loop`: an element list that is the same as the one from before is not repeated.

## Impact

`packages/agent`: `planner.ts`, `verifier.ts`.
