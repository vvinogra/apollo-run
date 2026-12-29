---
'apollo-run': patch
---

A replay whose target is not on the screen yet looks for it again for about 2.5 s, so a dialog that draws late no longer spoils it. `visible`, `text_equals` and the state checks say when a screen was read only in part. A platform warning about a step is in the reports of every test that has the step. A failing assertion on a screen that takes over a second to read ends as failed, not as error.
