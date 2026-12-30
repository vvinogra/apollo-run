---
'apollo-run': patch
---

On a dense screen, where the check of `expected_state` has to shorten its prompt, it keeps the screenshots of the screen the last action ended on and of the newest screen seen while waiting. On canvas, WebView and Flutter screens it is also sent the screenshot from before the action, and after a step that only waited it keeps the one from its own first wait.
