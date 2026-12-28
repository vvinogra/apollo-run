Bead: `appolo-n2y.1` (every group).

## 1. Devices and reruns

- [x] 1.1 Give each lease the app id of its device's platform
- [x] 1.2 Mark no-device skips; select and require tests under `--last-failed`; pick params rows by value
- [x] 1.3 Tests: push app id per platform, reruns after a missing device, reordered and edited rows

## 2. Steps

- [x] 2.1 Run every teardown step; report a failed teardown
- [x] 2.2 Judge `expected_state` text after the steps; allow `${memory.x}` remembered at the end
- [x] 2.3 Resolve secrets in a `remember` selector; key device steps in the replay cache
- [x] 2.4 Tests: teardown in runTest and in the reports, expected state order, the selector, the keys

## 3. Surfaces

- [x] 3.1 Dry-run checks of `app_file` and the artifacts directory
- [x] 3.2 Mask credentials in a base URL; keep artifact paths under the directory as given
- [x] 3.3 Help, README, docs, schemas and changeset
- [x] 3.4 Tests: dry run, debug line, symlinked artifacts directory, exit-code help

## 4. Follow-up (`appolo-noa`)

- [x] 4.1 Hold the last action step's self-heal until the expected state was checked
- [x] 4.2 Let the check-only step judge, not act, when no actions are left
