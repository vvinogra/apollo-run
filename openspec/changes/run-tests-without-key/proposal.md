## Why
`run_tests` needs a configured model and its provider key, although the agent that calls it is a model already. A user with a coding agent and no API key can drive a device by hand over MCP but cannot run their YAML tests.

## What Changes
- A run can be decided by the calling agent (`model: host`). Every planner, grounder and verifier call of the normal runner becomes a question; `run_tests` and `get_run` return it in `question`, and the new tool `answer_run` answers it and returns the next one. Setup, the action policy, secrets, `assert:` steps, retries, teardown, the replay cache and the reports do not change.
- `run_tests` takes `model` (`configured` or `host`). Left out, the configured model is used when it can be called, else the calling agent.
- An answer is checked against the schema a model's reply is checked against. The test's time limit does not count the time a question waits, and a question left for 10 minutes stops the run.
- The screenshot of a screen that shows a secret value is held back and its texts are listed instead.

## Impact
- `packages/mcp` (`host-model.ts`, `runs.ts`, `tools/run.ts`), `packages/runner` (the `llm` factory gets a hook that pauses the test's timeout; doctor wording), docs, README, skills.
- Spec: `mcp-server`, new requirements "Runs answered by the calling agent", "Questions keep secrets" and "Waiting for the calling agent".
- `apollo-run run` (the CLI) still needs a configured model.
