## Why
Android `input_text` could still report success with the wrong text in four cases (appolo-n2y.15, appolo-fs3): a default put back by `clear` stayed next to the typed text; a field no key reached read empty and passed; password fields and fields that already held text were never checked; and a field that refills itself, or a hinted field before API 26, slipped past the check or past its own key rules.

## What Changes
- A default that clearing, or the repair, puts back is selected and typed over, never typed next to or set.
- A field that reads as before and reports no change is typed into once more, then the action fails.
- Fields with text are checked for what stands where the text was typed; password fields by the number of characters.
- Before API 26 a hint is told apart from a value.

Out of scope: the iOS driver.

## Impact
- `drivers/android` (TypedText, ApolloActions, DriverServiceImpl), `drivers/android/sample`, device tests.
- Spec: `device-drivers`, requirement "Typed text arrives whole".
