## 1. Checks (bead appolo-n2y.13)

- [x] 1.1 Look-only mode in the agent loop; `flash` checks `expected_state` in its own step
- [x] 1.2 Planner `checks` verdict; store it; check again on replay; do not cache a mid-step check
- [x] 1.3 `--verify-expected`
- [x] 1.4 Tell the planner that cleared data needs the opt-in

## 2. Reruns and reporting (bead appolo-n2y.13)

- [x] 2.1 `notRerun` in summary.json and `--last-failed`
- [x] 2.2 `--fail-on-no-device`
- [x] 2.3 Dry-run wording, stale comments

## 3. Docs and release (bead appolo-n2y.13)

- [x] 3.1 Docs, help, skill, schemas, changeset

## 4. Follow-up (bead appolo-n2y.13)

- [x] 4.1 Show the check the screens around the last step's final action
- [x] 4.2 Tell the planner the wait limit; drop what a replayed step's look keeps
- [x] 4.3 Docs and help that still said a replay makes no model call
