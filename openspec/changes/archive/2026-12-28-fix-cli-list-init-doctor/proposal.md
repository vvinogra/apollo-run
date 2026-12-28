# Proposal

## Why
`apollo-run list` is offered as the pre-check for `run`, but it cannot preview a suite or an `--exclude-tag` selection and it disagrees with `run` on what is valid. Several flags and commands also accept input they silently drop, and `doctor` misses config errors that make `run` exit 2 (bead appolo-n2y.5, audit of release 0.2.1).

## What Changes
- `list` takes `--suite` and `--exclude-tag`, selects what `run` would with the same arguments, and reports the same invalid files: duplicate test ids, a broken suite, and nothing the selection leaves out.
- `list` with no selection also checks every suite file, every flow file and every env file, and shows each suite's name and description.
- `list --env <file>` is relative to the current folder, as for `run`; `list --tag ''` and `--env ''` are usage errors.
- **BREAKING** A single-value flag given twice is a usage error (it kept the last value without a word).
- `-h` inside a group of short flags (`run -qh`) shows help instead of running the tests.
- `run --allow` warns about names that only the MCP server's host mode reads; `run --help` marks them.
- `init` next steps follow the files that are there: no placeholder step for a real app id, no "name a model" step when one is configured, no app id question whose answer would be discarded.
- `doctor` checks the user config's `limits:` and `allow:`.

Out of scope: suite names and descriptions in `run`'s reports (`summary.json`'s `suiteName` stays the workspace folder), flow names and descriptions, and ignored sections of config files (appolo-n2y.4).

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `cli-setup`: what `list` selects and checks, repeated flags, grouped `-h`, host-mode `--allow` names, `init` next steps, the `doctor` user-config check.

## Impact
- `packages/cli` (args, main, list, init, run, help), `packages/spec` (`list.ts`; `suite.ts` shares its selection code with it), `packages/runner` (`doctor.ts`), `packages/mcp` (`diagnose_setup` keeps its own config check, `list_tests` keeps its output shape).
- `list --json` gains `suiteDetails` (same `schemaVersion`). `list` and `list_tests` can list new `problems`, so a workspace with a broken suite, flow or env file now exits 2.
