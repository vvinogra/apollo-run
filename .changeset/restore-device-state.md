---
'apollo-run': minor
---

Settings a test changes are now put back when it gives the device back: appearance, language, rotation and app permissions on Android and the iOS simulator, and on the simulator also a set location and a new Face ID / Touch ID enrollment. A suite that relied on one test's setting in the next has to set it in each test.

On iOS, `input_text` with `clear` and `erase_text` without a count now empty the whole focused field and fail when they cannot, `back` taps only a navigation bar's back button and fails when there is none, and `set_locale` says that a running app keeps its language until it is launched again. On Android, `set_locale` works on Android 14, and the permission names `location_when_in_use` and `motion` are accepted.
