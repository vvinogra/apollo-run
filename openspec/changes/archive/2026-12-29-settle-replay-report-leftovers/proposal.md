## Why

Four leftovers of earlier changes. A dialog that draws just after the screen was judged settled
spoils a replay. A screen read only in part is said to lack an element. A warning that several tests
share is in the reports under the first only. A failing assertion on a screen that takes over 1 s to
read can end as `error` rather than `failed`.

## What Changes

- Replay looks again for a target that no element matches before it misses.
- A missing element on a screen read only in part is "not found in the part of the screen that was read".
- Every test a platform warning is true of has it in the reports.
- The final-reading budget follows slow earlier readings.

## Capabilities

### Modified Capabilities

- `replay-cache`: an absent target.
- `assertions`: partial screens and the final-reading budget.
- `ci-reporting`: whose `load_warning` a refused step is.

## Impact

`packages/replay` (`refind` says a target is absent), `packages/runner`, `packages/assertions`. A
real miss takes about 2.5 s longer, and a hung driver after slow readings is cut off later.
