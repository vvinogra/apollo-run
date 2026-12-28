---
"apollo-run": minor
---

On Android, a session now takes away the location it mocked, puts the mock location app-op back, deletes the images it added to the gallery and restores the emulator camera's default image when it releases the device. A `push` step without `android_action` is warned about by `list`, a run and MCP `list_tests`, and the run's summary has a warning when only the shell posted it (`push_not_delivered`). An emulator attached with `adb connect` is listed as an emulator, and refusals that need the emulator console say which serial they need. A test can cap what teardown spends with `teardown_max_cost_usd`. `acquire_device` lists the actions the leased device cannot do, `act_on_device` refuses them, and the planner prompt no longer names them. `set_location` fails when a uid-wide mock location mode overrides the app's.
