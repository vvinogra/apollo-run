---
'apollo-run': patch
---

The check of `expected_state` no longer misses a toast that is drawn outside the element tree: on the screen after its first wait, on canvas, WebView and Flutter screens, and on the screen the last action ended on.
