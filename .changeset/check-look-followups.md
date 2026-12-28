---
'apollo-run': patch
---

The check of `expected_state` in `flash` is shown the screens around the last step's final action, so
a toast or snackbar that step produced still counts after it is gone. The planner is told the check
may wait at most five times, and what a replayed step's check writes down no longer stops later steps
from replaying.
