## Why

An audit of release 0.2.1 found that many mistakes in the YAML workspace load cleanly: a misspelled
`${secret.password}` is typed as written and the test can pass, unknown `apollo.config.yaml` sections
and `limits:` are dropped in silence, and bad selectors, push content and inbox settings only fail at
the step that uses them, after a device is leased and money is spent. Two checks tests need
(unchecked, enabled/disabled) do not exist. Bead `appolo-n2y.4` has the evidence.

## What Changes

- Loading a test fails on a misspelled `${...}` reference, on an empty or malformed `assert:` or
  `remember` selector, on push content the drivers would refuse, on a device step the platform it is
  bound to cannot run, and on incomplete settings of an inbox the test reads mail from.
- `apollo.config.yaml` sections apollo does not read, and `limits:` in it or in a `--models` file, are
  reported as warnings (CLI, `doctor`, MCP). They never fail a run.
- New asserts `unchecked`, `enabled` and `disabled`.
- `app_in_foreground` also takes `{ android: <id>, ios: <id> }`.
- A selector of one params row, by the id `list` prints (`auth/rows[1]`), runs that row.
- A brace pattern such as `{auth,pay}/*` is one selector, not split at its commas.
- A file with two YAML documents gets an error that says what to do.
- The mailpit inbox example in the spec package README uses mailpit's settings.

Out of scope: new configuration keys; checks that need a device, the network or secret values; unknown
keys in the user-level config outside `limits:`; checks that depend on which `--platform` a run names.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `test-dsl`: what loading a workspace rejects and warns about; selecting a test or one params row.
- `assertions`: the unchecked, enabled and disabled checks; a foreground app id per platform.

## Impact

`packages/spec` (loader, selection, schema), `packages/assertions` (evaluators; the selector syntax
moves to `spec` and is re-exported), `packages/otp` (inbox settings), `packages/security` (push
content rules, shared with `packages/devices`), and small changes where `runner`, `cli` and `mcp`
pass warnings on and describe assertions. A test that used to load and fail later now fails to load.
