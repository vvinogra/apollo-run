## 1. Logs (appolo-q7y.1)
- [x] 1.1 Host session starts device log capture at acquire into a private temp dir, stops it and deletes the dir at release
- [x] 1.2 `logs` tool: since session / last act, app scope by process (Android pids, iOS process name), `all` scope only with leave-app or other-apps, level and match filters, tail limit
- [x] 1.3 Crash and ANR extraction; every line through the redactor, the session mask and token patterns
- [x] 1.4 Tests

## 2. Save as test (appolo-q7y.2)
- [x] 2.1 Record each act whose device actions all ran, with its targets described from the observation it was grounded on
- [x] 2.2 `save_as_test` tool: steps to natural language and `device:` steps, asserts, validated by the test DSL, written inside the tests dir, no overwrite unless asked, dryRun
- [x] 2.3 Tests

## 3. UI tree (appolo-q7y.3)
- [x] 3.1 `ui_tree` tool over a fresh observation, masked, with a node limit
- [x] 3.2 Tests

## 4. Network (appolo-q7y.4)
- [x] 4.1 `acquire_device` `captureNetwork` (Android): proxy attached for the session, detached at release
- [x] 4.2 `network` tool: redacted summary of requests since the session began or the last act
- [x] 4.3 Tests

## 5. Install app (appolo-q7y.5)
- [ ] 5.1 `install_app` tool: env app_file or a workspace file, checked to be the session's app, then relaunched
- [ ] 5.2 Tests

## 6. Skills (appolo-q7y.6)
- [ ] 6.1 `appolo-reproduce-bug` and `appolo-fix-app` skills, installed with the others
- [ ] 6.2 README/docs pointers (coordinated with the README thread)
