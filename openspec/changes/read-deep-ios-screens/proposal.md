# Proposal

## Why

The iOS driver cannot read a screen whose views are about 60 deep or more, which React Native and web views reach. XCTest's snapshot fails with `kAXErrorIllegalArgument`; the driver then either returned an empty tree, so every `assert:` on the screen failed or passed on nothing, or the failure ended the runner and the session with it.

## What Changes

- A tree XCTest cannot read in one snapshot is read in pieces and put together, on a simulator or a real device.
- A failure XCTest records no longer ends the runner; the action that met it is answered as failed.
- Swipes, drags and long presses are sent as touches at their points, as taps are, on every screen: XCTest never stops looking for the app of a gesture on a screen it cannot read.
- Back, pinch and dismissing the keyboard fail with a reason on such a screen.
- A touch in an app drawn in landscape lands where the view tree says. Taps missed there before, and the touches above would have.

Out of scope: checking typed text on such a screen where XCTest cannot find the focused field; finding the back button or the elements to pinch in the pieces.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: deep screens on iOS.

## Impact

`drivers/ios`, a host test under `packages/devices`, the driver README and a changeset. No protocol or host API change.
