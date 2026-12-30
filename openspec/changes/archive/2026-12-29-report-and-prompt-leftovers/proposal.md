## Why

Four leftovers from the replay, report and prompt fixes: `remember` still said an element "is not visible" on a screen read only in part; past 50 lines, a warning many tests share crowded every other one out of `summary.md`; a model was sent the previous screenshot a second time when it was drawn like another one in the prompt; and a screen the app came back to while it was waited for kept only its first place in the list.

## What Changes

- `remember` says a missing element was not found in the part of the screen that was read, and the report shows that as a fixed text.
- Over 50 warnings, `summary.md` lists each distinct warning once before any is listed again.
- A previous screenshot drawn exactly as another screenshot of the prompt is not sent again: that screenshot's heading says it is the previous one too.
- A listed screen the app came back to is marked so, in a check's planner prompt and in the verifier's.

## Capabilities

### Modified Capabilities

- `assertions`: the partly read screen also covers `remember`.
- `ci-reporting`: which warnings `summary.md` shows over its limit.
- `agent-loop`: a repeated previous screenshot, and the mark on a screen the app came back to.

## Impact

`packages/assertions`, `packages/report-web`, `packages/runner` (report writing), `packages/agent` (prompts). No new option, no change to verdicts, exit codes or file formats.
