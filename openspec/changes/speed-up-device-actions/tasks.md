## 1. Phase timings
- [x] 1.1 `timing` FlashEvent from the agent loop (plan, ground, validate, perform, settle, verify) and the replayer (perform, settle)
- [x] 1.2 Runner sums them (`TestResult.timings`); Markdown summary and `summary.json` show time per phase
- [x] 1.3 Tests: event order, sums, merge, formatting

## 2. Settle on the device
- [x] 2.1 `ObserveWhenStable` RPC in driver.proto; Android StableObserver (a11y idle, tolerant thumbnail compare, settled frame returned, hierarchy without the second idle wait); capability `observe_when_stable`
- [x] 2.2 iOS: UNIMPLEMENTED stub (not advertised)
- [x] 2.3 Host: use it when advertised, fall back to polling on UNIMPLEMENTED; report wait, polls, observation time
- [x] 2.4 Measure on an emulator: before and after timings (settle 1.11 s -> 0.63 s per action, stub e2e; 1.40 s -> 0.83 s, 6 AndroidWorld tasks)

## 3. Typing
- [x] 3.1 Android: inject keys instead of `input text` / `input keyevent`
- [x] 3.2 On-device check: typing into forms (AndroidWorld subset): values correct, incl. 180 characters
