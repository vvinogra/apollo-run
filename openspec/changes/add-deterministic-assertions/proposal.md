## Why

Both sources let the model alone decide pass or fail, so false passes happen. Assertions give checks that need no LLM.

## What Changes

- `assert:` steps: visible, not_visible, text_equals, app_in_foreground, checked
- Selectors by id, text, label or role, matched against the live hierarchy with a wait
- Assertion failure fails the test even if the model said pass

## Out of scope

Visual regression against baselines (later).

## Capabilities

### New Capabilities

- `assertions`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
