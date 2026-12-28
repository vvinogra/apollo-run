## Why
An independent check of the last Android typing fixes found four rarer cases (appolo-n2y.15): a text with a line break failed in a field that drops characters, lost first keys ending at a space or comma passed, the check after unfocused typing failed a filtering field, and a tag field that lost a key got the tag twice.

## What Changes
- What a field made of a text with a line break is left as it is: such a text goes in in one go, so no key is lost.
- A part counts as following a separator only when something but separators came before it.
- A tag field that may have made a tag and then lost a key fails instead of being typed again.
- The check after unfocused typing allows a field to drop what formats a number.

## Limits
- Lost first keys that end at a space or comma after other text pass (`I agree` read as `agree`): they look like a tag the app made.
- A tag made at a space, not a comma, can still be made twice when a key after it is lost.
- A normal field that loses every key up to a comma, and more after it, fails instead of being repaired.
- A prefix field still fails a `clear` with a text that has a line break.
- Before API 26, a default that cannot be selected can stay next to a text the field re-cases or re-punctuates.
- With no field focused: an empty field, half of the text or less, and no field focused afterwards pass unchecked; a lost space, comma, bracket, dash or plus sign passes; before API 26 only key order is checked.

## Impact
- `drivers/android` (TypedText), its tests and device tests.
- Spec: `device-drivers`, requirement "Typed text arrives whole".
