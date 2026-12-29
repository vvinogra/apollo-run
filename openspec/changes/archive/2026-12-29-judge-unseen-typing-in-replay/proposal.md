## Why

Since iOS types into an input the app hides, typing that nothing is seen to take succeeds with a note. A replay dropped the note, so a step with nothing else to check passed from the cache with no model call, on a screen that may hold only an error message (appolo-n2y.68).

## What Changes

- A driver marks an action whose keys nothing was seen to take.
- A replay that meets the mark is a miss at that action: nothing more is replayed, and the live agent, told what was sent and that nothing was seen to take it, judges the screen. The step's entry is not healed.

## Impact

- Affected specs: `replay-cache`
- Affected code: `packages/devices`, `packages/runner`, `packages/agent`, the wording of the iOS runner's note
