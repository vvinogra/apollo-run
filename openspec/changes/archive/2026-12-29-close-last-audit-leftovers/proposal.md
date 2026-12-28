## Why

Two leftovers of the CLI and YAML audit let a run walk into something apollo already knows cannot work. A test that can run on both platforms loads with a step one of them refuses, and `list --platform` and `run --dry-run --platform` say nothing about it (G37). On an Android device attached with `adb connect` or wireless debugging, the agent is offered `set_network`, which can only fail there (G49).

## What Changes

- With a run platform, `list` and a run (dry or not) warn about each step that platform refuses, in `steps` and `teardown` alike. The test still loads and runs.
- An Android driver on a network serial lists `set_network` as unsupported, so neither the planner nor a host session is offered it.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `test-dsl`: a run platform's refused steps are warned about.
- `device-drivers`: a network serial has no network switch to offer.
- `mcp-server`: `set_network` over a network serial is listed as unsupported.

## Impact

`packages/spec` (`testWarnings`), `packages/devices` (`AndroidDriver.unsupportedActions`), `packages/mcp` (the refusal's wording). A `device: { network: online }` step still runs on such a device; `act_on_device` no longer performs `set_network` with `mode: online` there.
