Bead: `appolo-n2y.4`

## 1. Load-time checks (`appolo-n2y.4`)

- [x] 1.1 Misspelled references in tests, flows and env variables; `placeholders` tests cover flagged and literal forms
- [x] 1.2 Selector syntax in `spec`, checked at load; compile tests cover each malformed form
- [x] 1.3 Push content and platform support, shared with `devices`; compile and push tests pass
- [x] 1.4 Inbox settings checked for the inboxes a test reads; env and compile tests pass
- [x] 1.5 Two-document message; yaml source test passes

## 2. Configuration and selection (`appolo-n2y.4`)

- [x] 2.1 Unknown-section and ignored-`limits` warnings in CLI, doctor and MCP; loader and limits tests pass
- [x] 2.2 Brace-aware comma split and row selectors; selection, list and plan tests pass

## 3. Asserts (`appolo-n2y.4`)

- [x] 3.1 `unchecked`, `enabled`, `disabled`; evaluator tests pass
- [x] 3.2 `app_in_foreground` per platform, including save_as_test and reports; evaluator and compile tests pass

## 4. Docs and checks (`appolo-n2y.4`)

- [x] 4.1 Fix the mailpit example, document the new behaviour, add a changeset; `npm run check:plugin` passes
- [x] 4.2 `lint`, `build`, `test`, `spec:validate`, `check:attribution` pass and every `examples/` workspace lists cleanly
