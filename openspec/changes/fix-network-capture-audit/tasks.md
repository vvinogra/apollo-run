# Tasks

Bead: appolo-n2y.2

## 1. Capture starts (X1)

- [x] 1.1 Add `addons/apollo_capture.py` and take readiness from it; verify with a test whose fake mitmdump never prints its log line, a python3 test of the addon, and the two real-mitmdump tests
- [x] 1.2 Make `doctor` start mitmdump; verify with doctor tests for a start that fails and one that works

## 2. Android HTTPS (G45)

- [x] 2.1 Pass TLS through with a private CA and record the servers; verify with a fake-mitmdump test and a real-mitmdump HTTPS test
- [x] 2.2 Show the warning and `httpsNotCaptured` in the runner, report, MCP session and docs; verify with tests in those packages

## 3. Multi-device (C5)

- [x] 3.1 Capture every Android role and merge the HARs; verify with a runner test and a run-capture test of two devices

## 4. Integration

- [x] 4.1 `npm run lint`, `build`, `test`, `spec:validate`, `check:attribution`, `check:plugin` pass
