## Why
A `remember` step's messages quoted the text it read (`has text "4821"`) or, on an ambiguous match, the matching elements' texts, and assertion diffs and agent events showed the value once it was filled into later steps. Those reach the step and test messages, summary.json, JUnit and events.jsonl. The vault's scrub only masked a remembered value that was also a vault secret. A remembered value is often a one-time code or another value read off the app under test, so reports should treat it like a secret.

## What Changes
- Every value a `remember` step stores (3 or more characters; a replaced value too) is masked as `${memory.<name>}` in everything the runner reports: step, test and teardown messages, assertion diffs, the agent's step result and agent events. With or without a vault.
- `remember` messages never quote screen text: a read names the value's length, an ambiguous match lists the matches' roles and ids.
- The model still sees the values in its goals, since it has to type them.

## Impact
- `packages/runner` (`TestMemory.redact`, `runTest` scrub), `packages/assertions` (`readText` messages).
- Spec: `multi-device`.
