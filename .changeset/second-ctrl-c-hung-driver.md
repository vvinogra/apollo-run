---
'apollo-run': patch
---

- A second Ctrl-C during a run waits at most 1 second for a driver that hangs, then releases the rest and says which settings stayed changed.
