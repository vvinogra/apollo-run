# Proposal

## Why

A toast that appeared after the last action and went away during the last step's own wait, or that was up only during an
earlier wait of a check, reached no screen the check was judged from, so the check failed (bead appolo-n2y.27). Each
wait replaced the screens seen before it, or dropped them.

## What Changes

- A wait no longer replaces the screens of the action before it; the screens seen around it are kept beside them, and
  the check's planner and verifier are shown them.
- The same holds for replayed waits, and for waits made live after a replay stopped.

## Capabilities

### Modified Capabilities
- `test-dsl`: what the check is shown of the last step.
- `agent-loop`: the screens kept while a check waits.
- `replay-cache`: the screens the look at a replayed step gets.

## Impact

`packages/agent` (loop, planner and verifier prompts, context fit), `packages/runner` (replayer, run-test).
