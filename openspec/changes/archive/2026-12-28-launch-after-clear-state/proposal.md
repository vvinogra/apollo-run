## Why
`launch_app` with `clearState` sometimes failed on Android with "not in front after 10s". `pm clear` removes the app's task. While an activity in that task is still closing, Android waits 1 s and then kills every process the package has ("Destroy timeout of remove-task, attempt to kill"), including one launched in the meantime.

It also failed with the app closed, on the first launch after an install. `pm clear` can return before the force-stop it queued ("clearApplicationUserData" in the log) has run, and that force-stop removes the screen started in between.

## What Changes
- Before `pm clear`, the Android driver force-stops the app and waits until no task holds an activity of it.
- After `pm clear`, it waits until the tasks that held the app hold no activity, so another app's screen in them has closed too. Each wait is at most 10 s.
- After `pm clear`, it waits until the log shows that the queued force-stop has started, then force-stops the app once more, which returns only when the queued one is done. At most 5 s, and no wait when the log cannot be read or lacks the line `pm clear` writes before it returns.

## Impact
- `packages/devices` (`adb.ts`, `AndroidDriver.ts`) with tests. For each clearState launch, one `am force-stop` and two or three `dumpsys activity activities` reads, more while a screen is still closing, two or more `logcat -d` reads and, once the queued force-stop shows, a second `am force-stop`.
- Spec: `device-drivers`, new requirement "Launch after clearing state".
- No change to the driver APKs, the protocol or iOS.
