## Why

A run must be easy to review: finalrun's React report syncs video and steps; artemis adds plan, verdict reasons and live streaming.

## What Changes

- Port finalrun's report app (React + Vite)
- Add verdict source (assertion, verifier, model), cost per step, cache hit or live
- Live progress via server-sent events (finalrun #106)
- Fix black frame on seek (#107)

## Out of scope

Hosted sharing of reports.

## Capabilities

### New Capabilities

- `report-web`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
