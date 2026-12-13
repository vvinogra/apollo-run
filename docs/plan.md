# Plan

The reasoning behind the roadmap is in [comparison.md](comparison.md). This page lists what gets built, in what order.

## Milestones

| Order | Epic (bead) | OpenSpec change | Depends on |
|---|---|---|---|
| M0 | Repo bootstrap | (plumbing) | |
| M1 | Test DSL | `add-test-dsl` | M0 |
| M1 | Model routing | `add-model-routing` | M0 |
| M1 | Device drivers | `add-device-drivers` | M0 |
| M1 | Security baseline | `add-security-baseline` | M0 |
| M2 | Agent loop | `add-agent-loop` | DSL, routing, drivers |
| M2 | Deterministic assertions | `add-deterministic-assertions` | DSL, drivers |
| M2 | Run budgets | `add-run-budgets` | routing, agent loop |
| M3 | Replay cache | `add-replay-cache` | agent loop, assertions |
| M3 | CI reporting | `add-ci-reporting` | agent loop, budgets |
| M4 | MCP server | `add-mcp-server` | CI reporting |
| M4 | Report web | `add-report-web` | CI reporting |
| Backlog | iOS real devices, multi-device flows, environment actions, network capture | write a change first | |

`bd ready` always shows what can start now. `bd dep tree <epic>` shows the chain.

## Reuse map

- Port with attribution from finalrun-agent: `proto/finalrun/driver.proto`, `drivers/android`, `drivers/ios`, device discovery and recording, YAML loader and secret scrubbing, report web app, agent skills.
- Re-implement from artemis designs (no code copy needed): Flash and Pro profiles, validator, checker, context compression, MCP tool set and IDE installer, device pool, diagnose.
- Do not copy artemis `third_party/mobile_use`.
