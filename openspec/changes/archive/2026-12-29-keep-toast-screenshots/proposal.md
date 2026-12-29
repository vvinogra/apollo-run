# Proposal

## Why

Bead appolo-n2y.35: a toast drawn outside the element tree was still missing from a check's prompts in three cases: on
the screen after the first wait of a check with no action before it, once later screens took the only screenshot (a
regression); on canvas-like screens, where each changed pixel counted as a new element list and only one kept its
screenshot; and on the screen an action ended on when no element changed.

## What Changes

- The screen after a check's first wait keeps its screenshot, as the screen an action ended on does.
- "Lists no new element" is decided by the element lists alone, also on screens that are compared by their pixels.
- An end screen that differs from the screen before only in pixels is shown as a screenshot, with the one from before.

## Capabilities

### Modified Capabilities
- `agent-loop`: which screenshots a check and a verifier are shown.

## Impact

`packages/agent` (screens kept for a check, planner and verifier prompts, context fit).
