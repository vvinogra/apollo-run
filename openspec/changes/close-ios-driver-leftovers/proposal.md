# Proposal

## Why

The audit of the iOS driver left cases where it still reports success for things that did not happen: `assert: visible` passes for a button under the keyboard, `input_text` succeeds when keys were lost or swapped, and on a real iPhone a system app or a store install in front reads as the home screen. A host that is slow enough also loses the runner connection in the middle of a call.

## What Changes

- iOS elements wholly under the on-screen keyboard are marked not visible, as Android marks covered views.
- iOS `input_text` reads the focused field back. Lost or swapped characters are typed once more; a length limit, or a password the field did not take whole, fails.
- The runner is told the apps under test, the launched ones and the common system apps, on top of what `devicectl` lists.
- The iOS runner accepts the host's keepalive pings, so a long quiet call keeps its connection.
- The iOS build stops with install commands when the Swift code generators do not match the pinned runtime.

Out of scope: elements covered by an app's own overlay (a toast or a custom sheet drawn in the same window); checking typed text in a field the driver cannot read (a web view or a game that reports no focused field); Android's typed text.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: covered elements on iOS; typed text checked on iOS; a long iOS call keeps its connection.
- `ios-real-devices`: the apps the runner is told about.

## Impact

`drivers/ios`, `packages/devices` (app ids, `enterText` time limit), `packages/runner` (names the env's app ids to the driver), `scripts/build-drivers-ios.sh`, docs and a changeset. `Driver.expectApps` is a new optional method.
