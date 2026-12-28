# Restore the Android location and gallery, and say when a push cannot arrive

## Why

A session left two things on an Android device that later tests saw: the driver's mock GPS provider (with the mock location app-op allowed) and the images pushed to the gallery. A `push` step without `android_action` passed although the app never received anything, and nothing outside the step's own message said so. An emulator attached with `adb connect` was called a physical device.

## What Changes

- The Android driver takes its mock location away and puts the app-op back when the session is released, deletes the gallery images it pushed and takes its image off the emulator camera. It no longer allows the app-op before a test sets a location.
- A `push` without `android_action` that can run on Android is warned about by `list`, by a run and its dry run, and by MCP `list_tests`; a run where the shell posted it carries a warning problem (`push_not_delivered`) in its summary. No new required key.
- An emulator with an `ip:port` serial is listed as an emulator; refusals that need the emulator console say it needs the emulator's own `emulator-NNNN` serial.
- A test may cap what its teardown spends (`teardown_max_cost_usd`).
- `acquire_device` lists the actions the device cannot do and `act_on_device` refuses them; the planner's prompt no longer names them.
- A uid-wide mock location mode that is not `allow` fails `set_location`.
- The unused clipboard types in the drivers' JSON action models are removed.

## Capabilities

### Modified Capabilities

- `device-drivers`: cleanup of the mock location, pushed images and the camera image; how an emulator is recognised.
- `environment-actions`: a push that cannot reach the app is announced.
- `run-budgets`: a test's own teardown cost limit.
- `mcp-server`: actions a device cannot do in host mode.

## Impact

`proto/apollo/driver.proto` (`SetLocationRequest.reset`), the Android on-device driver (capability `reset_location`), `packages/devices`, `packages/security` (adb allowlist), `packages/spec`, `packages/runner`, `packages/cli`, `packages/mcp`, docs.
