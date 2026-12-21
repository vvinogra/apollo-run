# Batched actions A/B

Compares one action per planner turn with batched actions (models config `batch_actions`,
`APOLLO_BATCH_ACTIONS`) on form-heavy tests, through the apollo-run MCP server: `ab.mjs` starts
`packages/mcp/dist/bin.js` once per run with `APOLLO_BATCH_ACTIONS` set, calls `run_tests` (cache
off, no install), waits with `get_run`, and reads each test's `events.jsonl`.

The tests use the apps of Google's AndroidWorld emulator image (Contacts, Pro Expense, Broccoli,
Simple Calendar Pro, Tasks, Markor); `env/<app>.yaml` names each app. Any emulator with those apps
works.

```sh
npm ci && npm run build
set -a; . ../.env; set +a          # the model key (ANTHROPIC_API_KEY or another provider's)
node benchmarks/batch-actions/ab.mjs --device emulator-5558 --reps 2 --batch 4
node benchmarks/batch-actions/ab.mjs --out <dir> --report   # the table again from runs.jsonl
```

Arms alternate test by test, and the order flips each repetition. Output: `results/<time>/runs.jsonl`
(one line per run: status, time, planner turns, actions, planning time, cost, batches and dropped
batches) and `report.md`. The tests add data to the apps on every run (a new contact, expense...);
their assertions only check that the new item shows.
