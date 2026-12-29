---
'apollo-run': patch
---

The check of `expected_state` and the verifier are now given the screen after the check's own first wait in its place among the screens seen while waiting. It was listed ahead of older ones, so an error the app had recovered from could read as following the success.
