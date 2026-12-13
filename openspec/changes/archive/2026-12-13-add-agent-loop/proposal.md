## Why

Combine finalrun's planner/grounder with artemis's Flash and Pro profiles, pre-action validator and independent checker, and its context compression.

## What Changes

- Flash profile: one observe-decide-act loop
- Pro profile: planner, grounder, pre-action validator, verifier
- Index-first grounding with coordinate and vision fallback
- Context compression: older screenshots replaced by summaries, fixed token budget
- Loop guards: no-progress detection in code, not only in the prompt (artemis #217/#226)

## Out of scope

Exploratory crawling (artemis #125), council debate.

## Capabilities

### New Capabilities

- `agent-loop`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
