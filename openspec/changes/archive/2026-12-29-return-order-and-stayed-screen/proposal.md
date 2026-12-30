## Why

A re-check found two things a check is not told. A second return to a screen is not marked, so an error that came back after a success can read as recovered. And when the screen after a check's own first wait stays on display, its text that is no control is in no element list.

## What Changes

- Every listed screen the app came back to is marked. Once the screen changed again after the first return, each listed screen's heading also says when it was on.
- A check's planner is given the elements with text of a screen that its first wait ended on and that is still on display, unless the current list holds them all.

## Capabilities

### Modified Capabilities

- `agent-loop`: what a check and a verifier are told about waited screens.

## Impact

`@apollo-run/agent` only. `ActionScreens.again` and `latest` become `order`; `PlanInput` gains `stayed`.
