## 1. CLI setup commands
- [x] 1.1 `appolo doctor`: text and `--json` output, `--platform`, exit 0/1/2
- [x] 1.2 `appolo init`: env file and smoke test in the workspace's folders (follows `paths:`), keeps existing files, `--model` writes a missing user config, refuses home and nested workspaces
- [x] 1.3 Tests: the written files load and compile; doctor output and exit codes with a fake `runDoctor`
