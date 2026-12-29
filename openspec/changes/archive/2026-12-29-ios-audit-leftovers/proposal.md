## Why
An audit of the notes on merged PRs left iOS items still open (appolo-n2y.71): text typed after a tab or a Return went unchecked, keys nothing could take answered plain success on some screens, a failed launch did not say why, the Done over the keyboard was not listed on iOS 26, a spoiled iPad simulator stayed spoiled until erased, and two slow MCP calls sent no progress.

## What Changes
- A text is checked past a tab, a delete or a one-line Return, in the field that then has the keyboard.
- Keys nothing is seen to take say so on the home screen and, for text, on a deep screen.
- A failed launch passes on what XCTest said; a real iPhone lists all apps to deal with one of Apple's.
- A toolbar button inside a wrapper of no size is listed.
- A Home press returns once the app in front has left.
- The simulator runner has a bundle id of its own.
- `release_device` and `record_screen` stop report progress.

## Capabilities

### New Capabilities

### Modified Capabilities
- `device-drivers`: iOS typing, launch recovery, runner identity and toolbar buttons.
- `mcp-server`: progress of two more slow calls.

## Impact
`drivers/ios`, `packages/devices`, `packages/mcp`. The simulator runner is installed under a new id; the real-device runner keeps its own.
