## Why

On an Android screen that is never idle (a spinner, a carousel, a ticker), Home and hiding the keyboard take 11 seconds: UiAutomator waits up to 10 s for a quiet screen before it sends a key.

## What Changes

- Before Home, and before the Back that closes the keyboard, the driver waits for a quiet screen for 5 s at most.
- The Back action and `launch_app` keep UiAutomator's wait: a shorter one lost a Back to an app that ignores it while loading, and passed a launch of an app that then crashed.
- The toast listener, which nothing started or read, is removed.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: adds how long a key may wait for a quiet screen.

## Impact

Android driver only. A screen that goes quiet within 5 s behaves as before. One that stays busy for 5 to 10 s gets Home while still busy.
