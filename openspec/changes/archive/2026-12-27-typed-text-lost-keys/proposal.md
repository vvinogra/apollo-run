## Why
On Android, `input_text` of `qa@example.com` left `q@example.com` in the field on a CI emulator, and the action succeeded. The driver checks the field after typing into it, but only put right a missing end or keys in another order: a key lost in the middle was taken for the app's own formatting. A run would go on with the wrong text.

## What Changes
- Android: a field that was empty before typing and holds only some of the typed characters, in their order, is noticed wherever they are missing from.
- A missing end and keys out of order are set whole, as before. Characters missing before the end are typed once more first: `ACTION_SET_TEXT` gets past a field's key rules (`android:digits`, a numeric keyboard), so it is used only when the field does not drop the same characters again.
- The sample app can lose a key or refuse a character on request (`lose_a_key`, `refuse_a`), and on-device tests cover both.

Out of scope: fields that already held text, and password fields (their text is masked), which are still not checked; the iOS driver.

## Impact
- `drivers/android` (ApolloActions, TypedText), `drivers/android/sample`, device tests.
- Spec: `device-drivers`, requirement "Typed text arrives whole".
