## Why

An audit of the CLI and the YAML test format found places where apollo says or offers something it cannot do: a location that was never mocked reported as set, actions offered to a device that cannot perform them, a shell notification reported as sent to the app, calls in the driver protocol that answer "not implemented", and `role:` names that silently match nothing on the other platform. It also found things a test author needs and cannot say: a step for one platform only, a longer wait for a slow screen, and more time for teardown.

## What Changes

- Android `set_location` fails when the location could not be mocked, instead of reporting success.
- The live agent is no longer offered an action the leased device cannot do.
- A push without `android_action` on Android says it was posted by the shell and not delivered to the app.
- New step key `platform: android|ios`: the step runs on that platform only.
- New test keys `assert_timeout_s`, `teardown_timeout_s` and `max_actions_per_step`.
- `role:` accepts the common name of a control on both platforms, loading fails on a role name one typo away from a real one, and the role names are documented.
- The unimplemented `CopyText` and `PasteText` calls are removed from the driver protocol. No clipboard feature is added.
- The spec no longer promises an agent profile per test; the profile is chosen per run.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: Android location mocking reports failure; the protocol declares no clipboard call.
- `agent-loop`: the planner is offered only what the device can do; the profile is selectable per run.
- `environment-actions`: a push step says how it was delivered.
- `test-dsl`: platform-limited steps; per-test assertion, teardown and per-step limits.
- `assertions`: portable and checked `role:` names.
- `run-budgets`: a test may set its per-step action cap and teardown time.

## Impact

`packages/spec` (schema, compile, selector), `packages/assertions` (role matching), `packages/agent` (action catalog), `packages/devices` (drivers), `packages/runner` (step filtering, budgets, push message), `proto/apollo`, both native drivers (rebuilt at release), the test-writing docs and the `apollo-generate-test` skill.
