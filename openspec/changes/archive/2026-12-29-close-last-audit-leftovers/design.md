## Decisions

- **Warn, do not reject.** A step with no fixed platform and a teardown step still load: a test must stay loadable for the platform that can run it, and `--platform` narrows a run without changing which files are valid. The warning names the platform, the reason and, when the test can also run elsewhere, `platform:`.
- **Only with a run platform.** Without one, a cross-platform step is not known to meet the platform that refuses it, and a warning on every such test would be noise.
- **Drop the whole `set_network` action on a network serial.** Going offline is refused there, the speed and delay presets need an `emulator-NNNN` serial, and going online changes nothing a connected device lacks in the usual case. Narrowing only the `mode` values would need a second shape of the action in the planner's schema and the MCP input schema.

## Non-Goals

- Rejecting such a test at load.
- Detecting how a device is reached other than by its serial's form.
