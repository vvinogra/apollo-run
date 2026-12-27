---
'apollo-run': minor
---

New skill `apollo-explore-app`: ask your coding agent to "explore my app and find bugs". It walks the screens on a device, watches the log, the requests and the screen, confirms each bug, and saves it as a failing test. `save_as_test` now writes a restart as one step and says in `assertsHold` which checks already hold on the screen.
