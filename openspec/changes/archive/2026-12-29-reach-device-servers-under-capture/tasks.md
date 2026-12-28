# Tasks

Bead: appolo-n2y.12 (a server on the device itself)

## 1. Reach the device's ports

- [x] 1.1 Forward a free port of the computer to a device port while a capture proxy is attached, and remove those forwards with it; verify with adb and Android driver tests
- [x] 1.2 The capture addon asks for a forward for a loopback port that is not reversed and connects to it; verify with a python3 test of the addon and a real-mitmdump test
- [x] 1.3 Wire it into a run's and a session's capture; verify with run-capture and MCP host tests

## 2. Integration

- [x] 2.1 Docs and changeset; the emulator capture test also requests a server on the device
- [x] 2.2 `npm run lint`, `build`, `test`, `spec:validate`, `check:attribution`, `check:plugin` pass
