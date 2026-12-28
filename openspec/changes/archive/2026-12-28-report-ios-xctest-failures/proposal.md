## Why

Since the iOS runner outlives what XCTest cannot do (`read-deep-ios-screens`), XCTest calls that only record a failure report success: deep links, location and appearance on a real iPhone, and home, rotate, back, pinch, launch and switch. A launch or switch that failed also left the runner answering nothing, as XCTest waits for ever for an app it could not open.

## What Changes

- An action for which XCTest records a failure is answered as failed, with XCTest's reason.
- A launch or switch XCTest cannot do ends the runner, so that the host starts it again.
- Pinch says why it fails, and hide_keyboard no longer takes an unanswered query for "no keyboard".

## Capabilities

### Modified Capabilities

- `device-drivers`: how the iOS runner answers an action XCTest cannot do.

## Impact

`drivers/ios` only.
