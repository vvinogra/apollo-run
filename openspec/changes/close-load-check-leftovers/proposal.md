## Why

A sweep after the YAML load checks (#156, #164) found five ways a mistake still passes in silence, or
a valid intention cannot be written: a `flow:` call can check nothing without a word, text that looks
like a reference cannot be typed, `not_visible` on a role no control has always passes, a misspelled
`limits:` in the user-level config is ignored with `--models`, and `{secret.password` with no closing
brace is typed as written. Bead `appolo-n2y.14` has the evidence.

## What Changes

- A `flow:` call with `platform:` that keeps no step it can run fails at load.
- Loading gives warnings, shown by `list`, `run`, the reports and MCP `list_tests`: a `flow:` call
  that does nothing in the test, a flow whose asserts are all left out on a platform the test runs
  on, and a `not_visible` role that no control has, or that only one of the step's platforms has.
- A backslash before reference-like text (`\${env.HOME}`, `\$vars.user`, `\{secrets.x}`) keeps the
  text as written. `${secrets.x}` and `${memory.x}` cannot be written literally.
- `role:secure_text_field` also finds an Android password field.
- With `--models`, a key of the user-level config that nothing reads fails the run.
- An alias or typo of a namespace with no `$` and no closing brace is flagged when it ends the text.

Out of scope: warnings for roles outside `not_visible` (a wrong one fails at run time).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `test-dsl`: flow calls that do nothing, load warnings, the literal escape, the unclosed alias.
- `assertions`: password fields, `not_visible` role warnings.
- `ci-reporting`: unread keys of the user-level config, load warnings in the reports.

## Impact

`packages/spec` (compile, placeholders, selector, list), `packages/assertions` and `packages/devices`
(password fields), `packages/runner` (warnings, user config), `packages/cli`, `packages/mcp`.
