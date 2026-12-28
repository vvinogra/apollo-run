## Why
An independent check of the Android typing fixes found that `input_text` with `clear` still lost the first character, with success, in a prefix field that formats what follows, plus four rarer cases (appolo-n2y.15). Typing again could also send a message or make a tag twice (appolo-5qr), and typing with no field focused was never checked (appolo-958).

## What Changes
- A field that puts a value back is asked whether it keeps a prefix, whatever it makes of the rest of the text.
- A field that reads the same once set is emptied and set again before that counts as ignoring the set.
- A field that holds only what followed a line break, a space or a comma is left alone, and a text with a line break is never typed again.
- After typing with no field focused, the field that has focus by then is checked.

Out of scope: the iOS driver.

## Impact
- `drivers/android` (TypedText, ApolloActions, DriverServiceImpl), `drivers/android/sample`, device tests.
- Spec: `device-drivers`, requirement "Typed text arrives whole".
