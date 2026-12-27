---
'apollo-run': minor
---

New in test files:

- `platform: android` or `platform: ios` on a step or a `flow:` call runs it on that platform only.
- `assert_timeout_s`, `teardown_timeout_s` and `max_actions_per_step` set how long assertions wait, the time for teardown and the actions one step may use.
- `role:checkbox`, `radio`, `text`, `image`, `slider`, `progress`, `text_field` and `toggle` find the control on both platforms, and `role:button` also finds an Android image button. A role name one typo from a known one (`role:checkbx`) now fails the load; before, `not_visible` passed on it.

Fixed:

- Android `set_location` fails when the device does not accept the mock location, instead of reporting success.
- The agent is no longer offered actions the device cannot do (changing the network on iOS; biometrics on a physical device).
- A `push` step without `android_action` says that Android posted the notification from the shell and did not deliver it to the app.
- A misspelled section beside `models:` in the user-level config (`limit:`) is an error; before, the run silently kept the default limits.

Removed: the `CopyText` and `PasteText` calls of the driver protocol, which no driver implemented.
