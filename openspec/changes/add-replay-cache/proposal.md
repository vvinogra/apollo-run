## Why

Re-planning every step on every run is slow, costly and nondeterministic (finalrun gap 2, artemis #26, #154). Record a green run and replay it.

## What Changes

- Store resolved actions and selectors per step after a passing run
- Replay steps without the LLM; on a selector miss, self-heal that step only and update the cache
- `--no-cache`, `--update-cache` flags; cache keyed by test hash, step, app version, platform

## Out of scope

Sharing caches across machines (later; files can be committed).

## Capabilities

### New Capabilities

- `replay-cache`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
