## Why
`launch_app` with `clearState` sometimes failed on Android with "not in front after 10s". `pm clear` removes the app's task. While an activity in that task is still closing, Android waits 1 s and then kills every process the package has ("Destroy timeout of remove-task, attempt to kill"), including one launched in the meantime.

## What Changes
- Before `pm clear`, the Android driver force-stops the app and waits until no task holds an activity of it, for at most 10 s.

## Impact
- `packages/devices` (`adb.ts`, `AndroidDriver.ts`) with tests. For each clearState launch, one `am force-stop` and one `dumpsys activity activities`, more while the app is still closing.
- Spec: `device-drivers`, new requirement "Launch after clearing state".
- No change to the driver APKs, the protocol or iOS.
