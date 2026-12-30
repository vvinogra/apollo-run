## Why

Six limits the CLI and YAML audit's pull requests left open. A token in the path of a model's base URL reaches `--debug`, config errors and model errors. Without `--platform`, a run says nothing about a step the device it gets will refuse. `list` skips a broken flow at the top of a folder that flows share with suites or env files. `summary.md` omits the warnings `summary.json` has. Ctrl-C does not replace a dead driver before the restores that need it, and drops their errors.

## What Changes

- A path segment of a base URL that reads like a key is shown as `***`.
- A run without a run platform warns about refused steps once each test has its devices.
- `list` checks the top-level files with a `steps:` key of such a shared folder too.
- `summary.md` has a Warnings section.
- On Ctrl-C a dead driver is replaced before the restores that need it, and what a cleanup could not do is printed.

Not changed: `list` and `run --dry-run` without `--platform` still say nothing about refused steps (the test-dsl scenario "No run platform"), and env files in shared folders are still not judged ("A listing accepts shared folders").

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `test-dsl`: refused steps are warned about in a run without a run platform too.
- `cli-setup`: top-level flows of a shared folder are checked; base URL paths are masked.
- `ci-reporting`: `summary.md` lists warnings.
- `device-drivers`: Ctrl-C replaces a dead driver for its restores and prints failures.

## Impact

`packages/providers`, `packages/spec`, `packages/runner`, `packages/devices`, `packages/cli`.
