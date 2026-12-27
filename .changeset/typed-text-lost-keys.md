---
'apollo-run': patch
---

On Android, `input_text` into an empty field no longer succeeds with characters lost from the middle of the text ("q@example.com" for "qa@example.com"). The driver types the text once more and, if keys are lost again, sets it. Characters the field itself refuses (`android:digits`, a numeric keyboard) stay out, at the end of the text too.
