## Why

A run must be easy to review: synced video and steps, the plan, verdict reasons and live streaming.

## What Changes

- Port the existing React report app (its view model, layout and styles) as static HTML and TypeScript built by `tsc`, without React or Vite: runs, tests, step timeline and screenshots read from `summary.json` and `events.jsonl`
- Serve it read-only on loopback with `serveReport` (session token, CSP, no path traversal or HTML injection)
- Add verdict source (assertion, verifier, model), cost per step, cache hit or live
- Live progress via server-sent events
- Opt-in screen recording per test attempt (`appolo run --record-video`), played in step with the steps
- Fix black frame on seek
- The runner's events.jsonl holds no remembered value once its attempt finishes, also in the events written before the value was read: the viewer serves those files as they are (beads appolo-gqi.6)

## Out of scope

Hosted sharing of reports.

## Capabilities

### New Capabilities

- `report-web`

### Modified Capabilities

- `multi-device`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
