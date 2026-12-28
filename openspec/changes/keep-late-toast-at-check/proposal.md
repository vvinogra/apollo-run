# Proposal

## Why

A check that only looks is shown the screens around the last action of the step before it (bead appolo-n2y.13). The
verifier got them in place of the screens of the check's own wait, so a toast that appeared while the check waited
reached no screen it was given, and the check failed (bead appolo-n2y.22). A last step that ended with a wait also
lost the toast its tap had shown.

## What Changes

- The verifier of a check that waited is also shown the screen after its last wait.
- A wait that changed nothing no longer replaces the screens of the device action before it, live or replayed.

## Capabilities

### Modified Capabilities
- `agent-loop`: the screens a check that waited is judged from.

## Impact

`packages/agent` (loop, verifier and its prompt, context fit), `packages/runner` (replayer).
