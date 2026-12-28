---
'apollo-run': patch
---

The check of `expected_state` no longer fails when a toast or snackbar is gone after the last step's own wait, or was up only during an earlier wait of the check.
