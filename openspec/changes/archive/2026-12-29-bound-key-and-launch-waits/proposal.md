## Why

On an Android screen that is never idle (a spinner, a carousel, a ticker), Back, Home, hiding the keyboard and `launch_app` each take 10 to 11.5 seconds: UiAutomator waits up to 10 s for a quiet screen before it sends a key or looks at the window list. A tap on the same screen waits for nothing.

## What Changes

- Before a key, and after the launcher or a launched app shows, the driver waits for a quiet screen for 5 s at most.
- An app or the launcher is still reported only while it has a window on screen.
- The toast listener, which nothing started or read, is removed.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: adds how long a key and a launch may wait for a quiet screen.

## Impact

Android driver only. A screen that goes quiet within 5 s behaves as before. One that stays busy for 5 to 10 s now gets its key, or is reported, while still busy.
