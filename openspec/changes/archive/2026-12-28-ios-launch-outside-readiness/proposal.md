## Why
The iOS driver gave up on simulators that had just booted on a slow host. Its 60 s readiness budget started when it asked `simctl` to launch the XCTest runner, and after 30 s it stopped that launch and started another.

Measured on shared CI Macs (3 cores), on fresh simulators right after `simctl bootstatus`:
- From `simctl launch` to the runner's first output: 9 to 230 s over nine launches.
- From the runner's first output to its first hierarchy read: 2.6 to 5.9 s.
- With the default settings the driver failed to start on 2 of 4 simulators.

On a developer Mac (10 cores) the whole start takes 5 to 13 s.

## What Changes
- On an iOS simulator the readiness budget counts from when the runner is running, seen by its first output. Launching it and stopping it do not count.
- The launch is waited for on its own, at most 5 minutes (or the budget, if that is set longer). A launch that takes longer fails without a second one.
- The driver records how long it took to become ready, and how much of that the launch took. The run's debug log shows it.
- CI no longer raises the budget to 180 s.
- The error of a driver that was not ready in time names `APOLLO_READINESS_TIMEOUT_MS` and the value to set it above, and `help environment` lists the variable.
- A real iOS device reads the variable too; its default stays 120 s.

## Impact
- `packages/devices` (`readiness.ts`, `IosSimulatorDriver.ts`, a `readiness` field on `Driver`), `packages/runner` (one debug line), `.github/workflows/devices.yml`.
- A runner that runs but never answers still fails within 60 s of running, with one restart. A launch that never finishes now takes 5 minutes to fail, not 60 s.
- Spec: `device-drivers`, requirement "Readiness check".
- `packages/cli` (help). No change to the runner or the protocol; Android changes only in its error text.
