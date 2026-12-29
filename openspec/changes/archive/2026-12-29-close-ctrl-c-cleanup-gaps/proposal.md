## Why

The closing check of the audit found a Ctrl-C regression and three gaps: `apollo-run run` held back the whole cleanup while a dead driver was replaced, a restore that failed then was said twice, the warnings about refused steps were missing from the reports, and a listing missed some broken flows of a shared folder.

## What Changes

- On Ctrl-C, what needs no driver is released while a dead one is replaced, and a second Ctrl-C ends that wait.
- A cleanup that fails on Ctrl-C during a run is reported once, by the release.
- The warnings about steps a run's platform refuses are in `summary.json`, `junit.xml` and `summary.md`.
- A listing finds a broken flow that starts with a byte order mark or quotes its `steps` key.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: what Ctrl-C waits for, and where a failed restore is reported.
- `ci-reporting`: the run's reports hold its platform warnings.
- `cli-setup`: how a listing tells a broken flow by its text.

## Impact

`packages/devices` (base driver, signal cleanup), `packages/cli` (run), `packages/runner` (run warnings), `packages/spec` (listing).
