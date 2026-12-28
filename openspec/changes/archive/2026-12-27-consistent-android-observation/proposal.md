## Why
On Android, an observation made right after a tap or back could pair a screenshot of the previous screen with the elements of the new one. The driver settled on the old screen while the new one was still opening, and read the element tree only after it had encoded that screenshot. The agent then acts on a picture that is wrong, and the history says the screen did not change.

## What Changes
- `ObserveWhenStable` on Android reads the element tree between two frames. The result counts only when the frames match and no accessibility event came until the screenshot was encoded; otherwise the driver waits for the UI to go idle and reads both again, within the same cap.
- A screen that keeps reporting small updates is accepted after a few rounds on matching frames alone.

## Impact
- `drivers/android` (`SettledRead.kt` with JVM tests, `StableObserver.kt`), a second screen in the sample app and a device test that switches between the two.
- Spec: `device-drivers`, new requirement "Screenshot and elements of the same screen".
- No change to the protocol, the host or iOS.
