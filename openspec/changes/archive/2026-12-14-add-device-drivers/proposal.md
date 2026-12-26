## Why

Driving devices reliably is the base of everything. The existing gRPC drivers cover Android and iOS simulators but had repeated lifecycle bugs and no driver tests.

## What Changes

- Port the existing driver.proto and Kotlin/Swift drivers as `proto/appolo` and `drivers/`
- One `Driver` interface in `@appolo/devices`
- Fix known lifecycle bugs: port-forward leaks, stale UiAutomation, blind-sleep cleanup, tapPercent double division, iOS fps integer division
- Add drag, pinch, erase, appearance, locale and permission actions
- Device pool with per-device leases

## Out of scope

Real iOS devices (follow-up change), multi-device flows, cloud device farms.

## Capabilities

### New Capabilities

- `device-drivers`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
