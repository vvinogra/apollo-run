<!-- Beads epic: appolo-ins (`bd show appolo-ins`); each task group below names its child bead. -->

## 1. Design (appolo-ins.1)

- [x] 1.1 Proposal, design and spec for multi-device flows
- [x] 1.2 Test: `npm run spec:validate` passes

## 2. DSL per-step device targeting (appolo-ins.2)

- [x] 2.1 Schema: `devices:`, `on:` on steps, `{on, do}` steps
- [x] 2.1b Schema: `remember` steps
- [x] 2.2 Compiler: `ResolvedStep.device`, `CompiledTest.devices`, `on:` through flows, errors for unknown roles
- [x] 2.3 `${memory.x}` placeholders checked at compile time against earlier `remember` steps
- [x] 2.4 Suite selection: `--platform` skips a test with a role pinned to another platform (`suite.ts`)
- [x] 2.5 Tests: schema, compiler and placeholder unit tests

## 3. Lockstep orchestration (appolo-ins.3)

- [x] 3.1 Devices: `LocalDevicePool.acquireMany`, all or nothing, serialized in-process
- [x] 3.2 Runner: `runTest` takes a driver per role, runs `remember` steps and fills `${memory.x}`
- [x] 3.3 Runner: `runSuite` leases with several drivers, released together
- [x] 3.4 CLI: `appolo run` leases every role of a multi-device test, with per-role app ids; `--device` rejected for them
- [x] 3.5 Tests: pool unit tests, runner unit tests, end-to-end test with two FakeApps (`packages/cli/src/multi-device.test.ts`). The on-device case with two emulators waits for the Android emulator CI job and is tracked as a follow-up bead under `appolo-ins`.
