---
'apollo-run': patch
---

The check of `expected_state` is given the text of the screen after its own first wait even when that screen lists the same as the current one. It is no longer sent the same screenshot twice when the screen has not been redrawn since the last action or the first wait, which leaves room for the screenshots it compares.
