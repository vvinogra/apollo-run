## Why
The bundled skills start from something the user already knows: a bug report, a failing test, a feature to cover. Nothing helps a user who asks "explore my app and find bugs", although the host-mode tools already show everything that takes: the screen, the log, the requests, and a way to keep the steps as a test.

## What Changes
- New bundled skill `apollo-explore-app`: the agent maps and walks the app's screens within a limit, checks the log, the requests and the screen after each step, confirms every bug from a fresh start, and saves each bug a test can check as a failing test.
- It does nothing that cannot be undone or that reaches other people unless the user allowed it, and reports what it did not test.
- Installed by `--with-skills` and shipped in the Claude Code and Cursor plugin like the others.
- `save_as_test` writes a restart as one step and says in `assertsHold` which checks hold on the screen now. Trials showed the need: "Stop the app" as a step of its own can fail a run, since it ends with the app closed, and a check with a slightly wrong text passed with the bug in the app.

## Impact
- `skills/apollo-explore-app`, `plugins/apollo-run`, `packages/mcp` (the bundled skill list, `save_as_test`), docs.
- Spec: `mcp-server`, new requirements "Exploration skill", "Explored bugs become failing tests" and "Exploration does no harm".
