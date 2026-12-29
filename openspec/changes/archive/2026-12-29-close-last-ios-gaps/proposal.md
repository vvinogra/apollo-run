## Why

Six gaps of the iOS driver found by the closing check of the audit. Text and a counted erase report success with no field to take them, a web editor cannot be cleared, a password field that took nothing says nothing, an install after a given-up launch times out, a deep screen reads empty without XCTest's private request, and the driver does not start on an iPad simulator.

## What Changes

- `input_text` and a counted `erase_text` fail when no field has the keyboard, as Return and Delete do.
- A web editor left with its empty line counts as cleared.
- A password field as long as before says it reads as before, however much it held.
- `install_app` waits for the repair that follows a launch the caller gave up on.
- Without XCTest's private snapshot request, the screen's size is used.
- The simulator runner gets a launch screen, so it starts on an iPad simulator.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: iOS text actions, the recovered launch and the runner's start on an iPad.

## Impact

`drivers/ios`, `packages/devices`, `scripts/build-drivers-ios.sh`.
