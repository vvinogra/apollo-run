# Proposal

## Why

An audit of 0.2.1 found that the iOS driver reports success for things it did not do (`clear` appends to the old text, `erase_text` stops at 100 characters, `back` taps whatever button comes first, `set_locale` leaves the running app unchanged) and that settings one test changes stay on the device for later tests. Both make results depend on test order or on luck.

## What Changes

- iOS `input_text` with `clear` and `erase_text` without a count empty the whole focused field, and fail when they cannot.
- iOS `back` taps only a navigation bar's back button and fails when there is none.
- A driver restores, when it is released, the appearance, language, rotation and permissions its session changed, on Android and iOS; on the iOS simulator also a simulated location and a Face ID / Touch ID enrollment. This happens for passed and failed tests alike. **BREAKING** for a suite that relies on one test's setting carrying into the next.
- Where a driver can only apply an action later (iOS `set_locale`), the agent and MCP host are told so instead of a bare success.
- Portable permission names are documented; a name a platform cannot set fails with the names it can.

Out of scope: restoring the Android mock location, added gallery images, installed capture certificates and app data; changing when the runner resets a device; `set_locale`, `rotate` or `set_appearance` as YAML `device:` steps.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: settings a session changed are restored on release; iOS text clearing and back navigation; an action that takes effect later says so.
- `environment-actions`: a simulated location and a biometric enrollment are undone; portable permission names.

## Impact

`drivers/ios` (text entry, back, orientation and appearance restore), `drivers/android` (locale restore accepts a language list; `set_locale` permission), `packages/devices` (restore on dispose, permission errors), `packages/agent` and `packages/mcp` (the note on an action result), `Driver.perform` may return a note, docs and a changeset.
