## Decisions

- **Reset through `SetLocation`.** A `reset` field instead of a new RPC, so the iOS server needs no change. The host sends it only to a driver that reports `reset_location`: an older one would read the request as the location 0, 0.
- **Provider first, app-op second.** Android silently ignores `removeTestProvider` from an app that may not mock locations.
- **The app-op is not touched at start.** `set_location` already allows it on demand, so the value from before is read before apollo changes it.
- **Gallery images are deleted by their content-hash name**, through the media provider and then by path (for a file that was never indexed). The adb allowlist accepts only that name shape.
- **The camera image goes back to the default one.** The console can clear its poster but not say what was there before.
- **The app-op is written back only when it changed**, so a phone that refuses `appops set` reports no release failure.
- **The push warning is not a new required key.** A push posted by the shell still shows a notification, which some tests want.
