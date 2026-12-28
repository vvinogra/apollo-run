# Tasks

Bead: appolo-n2y.12 (the reversed ports; a server on the device itself is not part of this change)

## 1. Follow the forwards

- [x] 1.1 Read the forwards to other ports from `adb reverse --list`; verify with adb and Android driver tests
- [x] 1.2 Connect to the computer's port for the device's loopback in the capture addon, keeping connection reuse and the recorded address; verify with a python3 test of the addon and a real-mitmdump test
- [x] 1.3 Read them when a run's or a session's capture starts; verify with run-capture and MCP host tests

## 2. Integration

- [x] 2.1 Docs and changeset; the emulator capture test also requests a reversed port
- [x] 2.2 `npm run lint`, `build`, `test`, `spec:validate`, `check:attribution`, `check:plugin` pass
