---
'apollo-run': patch
---

On Android, `input_text` with `clear` no longer loses the first character in a field that puts a prefix back and formats the rest, and no longer types a message or a tag a second time: a field that holds only what followed a line break, a space or a comma is left alone, and a text with a line break is never typed again (it fails when characters are missing). Typing that began with no field focused is now checked in the field that took focus, and a field that strips characters no longer fails after one lost key.
