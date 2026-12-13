## Why

Neither source works in CI without help: finalrun's CI is the paid Cloud, artemis `batch` exits 0 on failed tests.

## What Changes

- JUnit XML and a JSON summary per run
- Exit codes: 0 pass, 1 test failure, 2 config or infra error
- Retries with flaky tagging
- Sharding across leased devices
- GitHub Actions example with an Android emulator

## Out of scope

Hosted dashboard.

## Capabilities

### New Capabilities

- `ci-reporting`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
