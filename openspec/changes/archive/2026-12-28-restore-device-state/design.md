# Design

## Context

Each test attempt leases a device and gets a driver of its own, which is disposed at release. The driver already undoes network conditions and the capture proxy from its cleanup stack, which runs last in, first out, while the on-device driver is still up.

## Decisions

**Restore in the driver's cleanup stack, not in the runner's reset.** Reset runs only after an error and after the on-device driver stopped; settings leak from passing tests too, and iOS rotation can only be set through the driver. The first change of a setting reads its value and registers one disposer, so the first value wins and an untouched setting costs nothing. `needsDeviceReset` does not change.

**Read, then restore exactly where the platform can tell.** Android: `cmd uimode night`, `settings` for rotation, the system locales, `dumpsys package` for permission grants and flags; the shell allowlist gains exactly these reads and writes. iOS simulator: `simctl ui appearance`, the global `AppleLanguages`/`AppleLocale`, the Biometric enrollment flag. Where the host cannot read a value, the runner remembers it: `SetOrientation` and `SetAppearance` with `UNSPECIFIED` put back what was there before the runner first changed it (iOS only; used for rotation on both iOS drivers and appearance on a real device). A runner that restarted has forgotten, and release says so. `simctl privacy` has no query, so a changed permission is reset to not asked (reading the simulator's private TCC database was rejected: undocumented and no location state); `simctl location` has no query, so a set location is cleared. A value that cannot be read becomes a release warning, not a failed action.

**iOS clearing is verified, not assumed.** The runner finds the element with keyboard focus, sends Command-A and one delete (any length, any cursor position), and reads the field until its text stops changing. A field that ignores the shortcut is deleted from its end. Success means empty, or showing its placeholder. Deleting forwards and backwards was tried first and left text behind when the cursor was in the middle.

**iOS back is the back button or nothing.** iOS 26 identifies it as `BackButton`. On iOS 18 the snapshot and the query give it no identifier and its label is the previous screen's title, so it is matched by position: it is flush with its bar's side, while every other bar item is inset. A button labelled `Back` covers buttons an app draws itself. Anything else is left for the agent to tap.

**`Driver.perform` may resolve to `{ note }`.** Relaunching the app after `set_locale` was rejected: it loses the screen the test is on. The note is a host constant, so it does not depend on the runner's build. Implementers that return nothing still fit the type.

**Android `set_locale` needs `WRITE_SETTINGS`.** Found while verifying the restore: on Android 14 `updatePersistentConfiguration` refused the driver, which borrowed only `CHANGE_CONFIGURATION`.

**Permission names.** Android gains `location_when_in_use` and `motion`. Simulator `camera` stays: `simctl privacy` accepts it and records the grant, although its help omits it. A list with a name the simulator lacks is refused before anything is changed.

## Risks / Trade-offs

- A suite that relied on one test's setting in the next now has to set it in each test → called out in the changeset.
- A permission pre-granted on a simulator by a script is reset after a test that changes it → documented; a test that needs it grants it in a plain-language step (`--allow set-permissions`).
- A killed process (SIGKILL) restores nothing → same as the existing network restore.
- An app's own bar button placed flush with the bar's side would be taken for a back button on iOS 18 → UIKit insets the items it lays out.
- The Android mock location is still not restored → out of scope (see the proposal).
