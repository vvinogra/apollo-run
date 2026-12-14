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
A *multi-device test* is any test that declares `devices:`, even with a single role; every rule below about multi-device tests applies to it.

`devices:` maps role names to `{platform?: android | ios}`. Role names match `^[a-z][a-z0-9_-]*$`. The first role is the default for steps without `on:`. A test without `devices:` is a one-device test with a single implicit role, `default`, and compiles exactly as before (no `device` on its steps). Alternative considered: device in the step text (`"@bob: open chat"`). Rejected: easy to misspell, and the text reaches the model.

### Step targeting with `on:`
A step object may carry `on: <role>`: `{on, do}` for a natural-language step (`do` is new, since a bare string cannot carry a key; `{do}` without `on:` is the same as a plain string step), and `on` beside `assert`, `flow` and `remember`. Compilation puts the role on every `ResolvedStep` of a multi-device test as `device` (steps without `on:` get the default role, so the runner never guesses). Inside a flow called with `on: x`, steps with no `on:` run on `x`; a step with its own `on:` keeps it, so a flow that hard-codes `on:` can only be used by tests that declare that role. `on:` in a test without `devices:`, or naming an unknown role, is a compile error that names the declared roles.

`expected_state`: text entries are still joined into the last action step of `steps` and so run on that step's role; with no action step in `steps`, the check-only step runs on the default role. `expected_state` asserts accept `on:` (`{on: bob, assert: ...}`); text entries do not.

Platforms: a role with a `platform` must be listed in the test's `platforms:` when both are set (compile error otherwise). When the test's `platforms:` lists more than one platform, every role must name its own (compile error otherwise), since a device filter holds one platform. A role without a platform takes the run's platform (`--platform`); without one, the test's single `platforms:` entry; without that, any platform. A run with `--platform p` skips a multi-device test that has a role pinned to another platform, with a reason naming that role. That skip lives beside the existing one in `packages/spec/src/suite.ts` (`platformSkipReason` and the header-only `TestHeader` filter, which then also reads `devices:`). The CLI gives each role the app ids of its platform (`env.app[platform]`, both when the role's platform is open).

### Shared memory
`{on: alice, remember: {as: name, text_of: selector}}` reads one element on alice's screen. Its value is the element's `text`, normalized like `text_equals` (whitespace collapsed and trimmed); when that is empty, its `label`. The step polls `waitForStable` until exactly one element matches with a non-empty value, up to the assertion timeout (default 5 s), on the test's clock and signal. It then fails with a message that says what it saw: no match, several matches (listed like an ambiguous `text_equals`), or an empty value. A value that contains `${` fails the step too, so text read from the screen can never become a `${secrets.x}` placeholder that the vault would type, or another placeholder.

`remember` may appear in `setup` and `steps` (including in flows they call), not in `expected_state` or `teardown`. Names match `^[A-Za-z0-9_-]+$`; remembering a name again replaces its value (the last read wins). An env variable may not hold `${memory.x}`, like any other reference.

`${memory.name}` is kept as a placeholder by the compiler, the way `${secrets.x}` is: it may appear in step text, assertion fields, flow `with:` values and params rows, and an inserted value that holds one keeps it as a placeholder (it is not an error, unlike `${params.x}` there). The joined-reference guard covers it like the other namespaces. After flows are inlined, the compiler walks the sequence in run order and reports any use of a name that no earlier `remember` stores. Run order is the runner's: setup, steps, then expected_state asserts, then teardown; `expected_state` text is judged as part of the last action step of `steps` (or right after the steps when there is none), so it is checked at that point. `${memory.x}` where nothing would fill it is a compile error: the test `name` and `description` (also through a params row used there), `flow:` names and flow param defaults. The runner replaces placeholders when the step starts, in the step text and in the `goal` and verifier `expected` text built from `expected_state`, inserting values as they are (never rescanned). It applies the same boundary check as `substitute()`: when a value joins the text next to it into a `${...}` reference that was not in the source (a value `$` before `{secrets.x}`), the step fails before anything reaches the agent or the vault. A teardown step can still meet an unset name when the test stopped before its `remember` ran: that teardown step fails with `memory "name" was not set (the step that remembers it did not run)`.

Memory values go through the vault's scrub like any text, so a remembered secret is still masked in reports. Memory lives for one attempt of one test; a retry starts empty.

Alternative considered: letting the model write memory through a planner tool (finalrun #128). Deferred: it needs an agent intent and makes runs depend on the model's choice of what to store.

### Lockstep orchestration
`RunTestInput` gains `devices?: Record<role, { driver, platform?, appIds? }>`; without it `driver`, `platform` and `appIds` work as today. With it, `driver` is the default role's driver (so `input.driver.device?.platform` stays meaningful), and a test that declares `devices:` always runs with the map, even with one role. The runner keeps its single sequence and gives each step its role's driver, platform and app ids (for `runFlashStep`, the foreground check and assertions). Every per-step mechanism (budgets, grace on abort, assertions, events) is unchanged. Each role's driver is wrapped by the same in-flight tracker, so the grace wait and `deviceSettled` cover every device; `deviceSettled` is false when any device may still have a call running, and the suite then releases every device of the test with `reset: true`. Step records and events carry `device`.

The replay cache is not read or written for a multi-device test, nor for a test that has a `remember` step or uses `${memory.x}`: cache keys hold the compiled text, and the cached actions would hold the values of an earlier run.

### Leasing several devices
`LocalDevicePool.acquireMany(filters, signal)` returns drivers in filter order:

1. It lists devices once and fails at once when the connected devices cannot cover every filter, counting each device once (e.g. `needs 2 android devices, 1 usable connected`).
2. It assigns devices most constrained first (filters with an `id`, then with a `platform`, then the rest), each through the normal `acquire` queue, so a role without a platform cannot take the only device another role of the same test can use.
3. Multi-device acquires in one process run one at a time (a mutex), so two of them never each hold part of what the other needs.
4. On any failure or abort the devices already leased are released (all of them, even if one release throws) before it rejects.

The pool has no overall acquire timeout: the caller's signal bounds the wait, and `notReadyTimeoutMs` bounds a wait for devices that stay booting or offline (counting only devices this call has not leased yet). Calls run one at a time, so one that waits also holds up later calls that need other devices. Across processes the device lock files still guarantee one test per device, but two processes each leasing part of one set can wait for each other until a signal stops them; the docs say to run one multi-device process per set of devices.

`DriverLease` in the suite runner gets an optional `devices?: Record<role, { driver, platform?, appIds? }>` (its `driver` is the default role's). runSuite passes it to `runTest` as `devices`, a role's lease `appIds` overriding `testOptions.appIds`; its `release` releases every device (all settled; a failure is a `device` problem). The CLI fills it for multi-device tests, with each role's app ids; it hashes no app build for them, since their replay cache is off. `--device <id>` selects one device, so it is rejected for a multi-device test (that test errors with reason infra and a message saying so).

## Risks / Trade-offs

- [Cross-process hold-and-wait] → serialize in-process; document running one multi-device process per device set; the caller's signal bounds the wait.
- [A new `ResolvedStep` kind] → `remember` reaches `cacheStepText`, `expectedText`, reports and the MCP server; each is checked with `codegraph impact ResolvedStep` when the DSL change lands.
- [Two emulators in CI are slow] → the on-device case is one short test on two Android emulators, in the existing emulator job if the runner has the memory, otherwise skipped with a note.
- [No replay for multi-device] → stated in reports and docs; can be added later with a per-role cache scope.
