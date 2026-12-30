## Why

The planner is not given the element list of the screen after a check's own first wait when it
matches the full list of the current screen. Its prompt holds only the interactive elements of the
current screen, so the other text is then in no list. The planner is also sent the screenshot of the
screen an action or a first wait ended on when that image is the current screenshot, which takes the
prompt room of screenshots it compares.

## What Changes

- A first-wait list is left out only when the prompt holds that list.
- An end screenshot that is the current screenshot is named, not sent a second time, as the verifier
  already does.

## Capabilities

### Modified Capabilities

- `agent-loop`: when a first-wait list may be left out, and no second copy of the current image.

## Impact

`packages/agent`: `planner.ts`. Some check turns are one image cheaper; a prompt may list one
screen more.
