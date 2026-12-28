---
'apollo-run': patch
---

On Android, `input_text` no longer succeeds in these cases with the wrong text: with `clear` on a field that puts a default back (the default is now typed over), when not one key reaches the field (typed once more, then the action fails), and when keys are lost in a password field or in a field that already held text.
