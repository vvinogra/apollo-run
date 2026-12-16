## Why
Getting from a fresh install to a first run took a hand-made workspace, a models config written from the docs, and trial and error over missing tools: `appolo run` stops at the first problem it meets. The readiness checks already existed (`runDoctor`, the MCP server's `diagnose` tool) but the CLI had no way to run them.

## What Changes
- `appolo doctor [--platform android|ios] [--json]` runs `runDoctor` and prints each check with its status and fix; exits 0 when no check failed, 1 when one did, 2 on a usage error.
- `appolo init [--android <id>] [--ios <id>] [--model <provider/model>]` writes an env file (`dev.yaml`) and a smoke test into the workspace's env and tests folders, never overwriting a file; with `--model` it writes the user-level models config when there is none. It refuses the home directory and a directory inside another workspace.

## Impact
- `packages/cli` (`doctor-command.ts`, `init-command.ts`, `main.ts` usage).
- Spec: new `cli-setup` capability.
