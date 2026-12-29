# Proposal

## Why

Two limits the audit PRs left (bead appolo-n2y.30): a toast that is drawn on the screen but not in the element tree,
seen only during a wait, was in no screen the check was judged from; and on an Android device reached over the network
the planner was not told why it has no network switch, so it could try the Settings app and cut its own connection.

## What Changes

- A wait screen that lists no new element but differs in pixels is kept (at most two) and shown as a screenshot, with
  the screenshot from before the action for comparison. They are the first screenshots the prompt budget drops.
- The planner is told that such a device must stay online, in the Settings app too.

## Capabilities

### Modified Capabilities
- `agent-loop`: screenshots of pixel-only screens seen while waiting; what the planner is told of a device reached over the network.

## Impact

`packages/agent` (loop, planner and verifier prompts, context fit).
