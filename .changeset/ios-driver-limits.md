---
'apollo-run': patch
---

On iOS, `back`, `pinch` and `hide_keyboard` work on screens too deep for XCTest, and typed text is checked there and up to the first tab or line break. A screen read only in part no longer passes `not_visible`: the step errors. `input_text` says when the field reads as it did before. A cancelled launch no longer leaves the runner held, a real iPhone keeps its simulated location over a runner restart, and release replaces a hung runner.
