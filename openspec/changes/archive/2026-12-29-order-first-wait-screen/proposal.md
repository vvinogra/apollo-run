## Why

A check's planner and the verifier are given the screen after the check's own first wait ahead of
the screens the earlier step saw while waiting, which are older. They read those screens as oldest
first, so an error the app recovered from reads as following the success, and a late failure reads
as followed by the earlier success.

## What Changes

- The screen after a check's own first wait is given where it was seen among the waited screens.

## Capabilities

### Modified Capabilities

- `agent-loop`: the order of the screens seen while waiting.

## Impact

`packages/agent`: `flash.ts`, `planner.ts`, `verifier.ts`, `prompts/verifier.md`. The same text and
images, in another order.
