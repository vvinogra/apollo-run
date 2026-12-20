## 1. wait_for and observe changes (appolo-05x.1)
- [x] 1.1 `wait_for` tool: log, request, element, gone; timeout ≤ 60 s; result and fresh observation
- [x] 1.2 `observe { changes }`: added/removed elements, full list on a new screen
- [x] 1.3 Tests

## 2. export_report (appolo-05x.2)
- [x] 2.1 `export_report` writes Markdown and screenshots under the workspace, masked
- [x] 2.2 Tests

## 3. Crash to source (appolo-05x.3)
- [x] 3.1 Env `symbols:` per platform; discovery next to app_file; `install_app { symbols }`
- [x] 3.2 Android retrace from mapping.txt; iOS atos with a dSYM on macOS
- [x] 3.3 Tests

## 4. Host screen recording (appolo-05x.4)
- [x] 4.1 `record` start/stop under the workspace, stopped at release, length capped
- [x] 4.2 Tests

## 5. Network faults (appolo-05x.5)
- [x] 5.1 mitmdump addon applying fault rules; `network_fault` tool behind the network-faults opt-in; rules listed and cleared at release
- [x] 5.2 Tests

## 6. iOS network capture (appolo-05x.6)
- [x] 6.1 `ios-network-capture` opt-in; simulator local capture with the CA in the simulator keychain; real device LAN proxy with setup instructions in the result
- [x] 6.2 docs/ios-network-capture.md (simulator and real device setup)
- [x] 6.3 Tests

## 7. App state (appolo-05x.7)
- [x] 7.1 `app_state` files, prefs, text files and read-only SQLite on Android (run-as) and iOS simulators; masked
- [x] 7.2 Tests

## 8. Perf probes (appolo-05x.8)
- [x] 8.1 `perf` frame stats and memory on Android, memory on iOS simulators, `reset`
- [x] 8.2 Tests

## 9. Skills and docs (appolo-05x.9)
- [x] 9.1 Skills and docs use the new tools
- [x] 9.2 Tests (skills install test, spec scenario map)
