## Context

finalrun #90 and #128 tried multi-device runs: two devices of one platform, a planner that picks which device acts next, and a shared memory the agent writes into. They were never merged, partly because the agent choosing the device made runs hard to reproduce. appolo-run tests are YAML files with natural-language steps, deterministic assertions and per-test budgets (see `packages/runner/src/run-test.ts`).

## Goals / Non-Goals

**Goals:**
- Two or more devices in one test, any mix of platforms.
- The test author, not the model, decides which device each step runs on.
- Values found on one device can be used on another, without the model in between.
- Everything that works for one device (budgets, assertions, teardown, reports, retries) works unchanged.

**Non-Goals:**
- Concurrent steps on several devices; the replay cache for multi-device tests.

## Decisions

### Roles, declared in the test
`devices:` maps role names to `{platform?: android | ios}`. Role names match `^[a-z][a-z0-9_-]*$`. The first role is the default for steps without `on:`. A test without `devices:` is a one-device test with a single implicit role, `default`, and compiles exactly as before (no `device` on its steps). Alternative considered: device in the step text (`"@bob: open chat"`). Rejected: easy to misspell, and the text reaches the model.

### Step targeting with `on:`
A step object may carry `on: <role>`: `{on, do}` for a natural-language step (`do` is new, since a bare string cannot carry a key), and `on` beside `assert`, `flow` and `remember`. Compilation puts the role on every `ResolvedStep` as `device`. Inside a flow called with `on: x`, steps with no `on:` run on `x`; a step with its own `on:` keeps it. `on:` in a test without `devices:`, or naming an unknown role, is a compile error that names the roles. `platforms:` at test level still filters the run; a role with a `platform` must be in it when both are set.

### Shared memory
`{on: alice, remember: {as: name, text_of: selector}}` uses the assertion selector engine on alice's current screen (the same polling for a stable screen as assertions use) and stores the matched element's text under `name`. It fails the step when no element or more than one element matches. `${memory.name}` may appear in step text, `with:` values and assertion fields. The compiler checks every use against the `remember` steps before it (in sequence order, setup and steps before expected_state and teardown), so a typo or a use before the value exists is a compile error. The runner substitutes values when the step starts. Memory values go through the vault's scrub like any text, so a remembered secret is still masked in reports. Memory lives for one attempt of one test; a retry starts empty. Alternative considered: letting the model write memory through a planner tool (finalrun #128). Deferred: it needs an agent intent and makes runs depend on the model's choice of what to store.

### Lockstep orchestration
The runner keeps its single sequence and picks the driver for each step from `drivers[step.device]`. Every per-step mechanism (budgets, grace on abort, assertions, events) is unchanged. `deviceSettled` is false when any device may still have a call running; the suite then releases every device of the test with `reset: true`. Step records and events carry `device`. The replay cache is not read or written when a test has more than one role, since its key is per screen and app of one device.

### Leasing several devices
`LocalDevicePool.acquireMany(filters, signal)` returns drivers in filter order. Multi-device acquires in one process run one at a time (a mutex), and each one waits through the normal `acquire` queue, so two of them never each hold half of what they need. On any failure or abort the devices already leased are released before it rejects. Across processes the device lock files still guarantee one test per device; two processes each leasing part of a set can wait for each other until the acquire timeout or signal, which is documented. `DriverLease` in the suite runner gets an optional `drivers` map; the CLI fills it for tests with `devices:`.

## Risks / Trade-offs

- [Cross-process hold-and-wait] → serialize in-process; document running one multi-device process per device set; the caller's signal bounds the wait.
- [Two emulators in CI are slow] → the on-device case is one short test on two Android emulators, in the existing emulator job if the runner has the memory, otherwise skipped with a note.
- [No replay for multi-device] → stated in reports and docs; can be added later with a per-role cache scope.
