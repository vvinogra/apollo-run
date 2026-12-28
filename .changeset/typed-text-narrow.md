---
'apollo-run': patch
---

On Android, `input_text` no longer fails when a field drops characters of a text with a line break (a number or emoji filter), or when a field that took focus while the text was typed only drops what formats a number. A lost leading space or comma is typed again instead of passing, and a tag field that lost a key after a comma now fails instead of making the tag twice.
