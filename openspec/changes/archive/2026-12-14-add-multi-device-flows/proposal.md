## Why

Many real flows need two devices at once: a chat message sent on one phone and read on the other, a call, a pairing code shown on one device and typed on another. finalrun-agent cannot do this (finalrun #137; the maintainer says it is not supported), and its two attempts, #90 and #128 (the `parallel-device-support` branch), were never merged. They ran at most two devices of one platform in lockstep with a shared memory. appolo-run takes the same model and makes it deterministic and testable.

## What Changes

- A test file may declare `devices:`, a map of role names (`alice`, `bob`) to an optional platform. Without it a test has one device, as today.
- A step targets a role with `on:`: `{on: bob, do: "..."}`, `{on: bob, assert: ...}`, `{on: bob, flow: ..., with: ...}`. A plain string step runs on the first declared role. Steps inside a flow called `on:` a role run on that role unless they name their own.
- Shared memory: a `remember` step (`{on: alice, remember: {as: code, text_of: "<selector>"}}`) reads an element's text on a device and stores it for the test; later steps and assertions on any device use it as `${memory.code}`. Values are filled in at run time, just before a step runs.
- Lockstep: the runner runs the steps one at a time, in file order, each on its role's driver. Budgets, verdicts, assertions, teardown and reports work as for one device; every step record names its device.
- Device pool: `LocalDevicePool.acquireMany` leases one device per role, all or nothing, so two multi-device tests cannot each hold one device and wait for the other.
- The suite runner and the CLI lease every role of a test and release them together.

## Out of scope

- Steps that run at the same time on several devices (parallel blocks). Lockstep is enough for chat, call and pairing flows and keeps runs deterministic.
- The replay cache for multi-device tests: they always run live in this change.
- Mixing real devices and emulators by rule, or picking devices by model name.
- Web or desktop participants.

## Capabilities

### New Capabilities

- `multi-device`: tests that drive two or more devices, with per-step targeting, shared memory and lockstep orchestration.

## Impact

- `packages/spec`: schema (`devices`, `on`, `remember`), compiler (`ResolvedStep.device`, `CompiledTest.devices`), `${memory.x}` placeholders.
- `packages/devices`: `acquireMany` on the pool.
- `packages/runner`: `runTest` takes a driver per role; `runSuite` leases take several drivers.
- `packages/cli`: `appolo run` leases every role.
- Tracked in beads under epic `appolo-ins` (`appolo-ins.1` design, `appolo-ins.2` DSL, `appolo-ins.3` runner).
