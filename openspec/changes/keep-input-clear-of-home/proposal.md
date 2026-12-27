## Why
A swipe soon after the Home key sometimes failed with "UiAutomation refused input event ACTION_MOVE". When Home is released, Android's input dispatcher sets a deadline 500 ms later. If input is waiting when the deadline comes, it drops that event and cancels the gesture, although Home was handled long before ("Dropped event because of pending overdue app switch" in the device log).

## What Changes
- The Android driver notes when it pressed Home. Before a gesture, tap or key that would still be going on at the deadline, it waits until 600 ms after Home. Input that ends earlier, or starts later, does not wait.
- `press_key` with `home` or `app_switch`, which the host sends over adb, returns 600 ms after the key.

## Impact
- `drivers/android` (`AppSwitchGuard.kt` with JVM tests, `ApolloActions.kt`, `DeviceActions.kt`), `AndroidDriver.ts`, a device test.
- Spec: `device-drivers`, new requirement "Input clear of the Home key's deadline".
- No change to the protocol or iOS.
