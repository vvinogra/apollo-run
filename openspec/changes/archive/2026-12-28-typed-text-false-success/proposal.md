## Why
The repair of typed text could still end in success with the wrong text on Android (appolo-d9j). A field that puts a default back when emptied was typed into again on top of that default, and the result counted as the app's formatting. A field that refused to be cleared was left short of characters, with success.

## What Changes
- Android: the second typing pass runs only when the field stayed empty after clearing. Otherwise the whole text is set.
- Android: a refused clear fails the action.
- The sample app can refill its email field and refuse to have it set (`refill`, `refuse_set`), with on-device tests.

Out of scope: `input_text` with `clear` on a field that puts a default back types next to that default; the iOS driver.

## Impact
- `drivers/android` (TypedText), `drivers/android/sample`, device tests.
- Spec: `device-drivers`, requirement "Typed text arrives whole".
