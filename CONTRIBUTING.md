# Contributing to apollo-run

## Build and test

```bash
npm ci && npm run build && npm test
npm run lint && npm run spec:validate
npm i -g @beads/bd @fission-ai/openspec @colbymchenry/codegraph   # project tooling, once per machine
```

The device drivers build separately: `scripts/build-drivers-android.sh` (JDK 17, Android SDK) and `scripts/build-drivers-ios.sh` (macOS, Xcode 16+). [drivers/README.md](drivers/README.md) has the details. Inside the checkout, `npm exec --no -- apollo-run run ...` runs the CLI once `npm ci` has run again after the first build: npm links the `apollo-run` bin only when `dist/bin.js` exists, and `--no` keeps npm from fetching the published `apollo-run` package from the registry.

## Repository layout

| Path | What |
| --- | --- |
| `packages/spec` | YAML test DSL, env files, secrets |
| `packages/agent` | agent loop: Flash and Pro profiles, planner, grounder, validator, verifier |
| `packages/devices` | `Driver` interface, Android and iOS adapters, device pool |
| `packages/providers` | model routing per role, timeouts, cost |
| `packages/assertions` | deterministic `assert:` checks |
| `packages/replay` | replay cache |
| `packages/runner` | runs, budgets, retries, sharding, reports, exit codes |
| `packages/otp`, `packages/network`, `packages/security` | one-time codes, network capture, secure defaults |
| `packages/cli`, `packages/mcp`, `packages/report-web` | the `apollo-run` command, the MCP server, the report viewer |
| `drivers/`, `proto/apollo` | native on-device gRPC drivers and their protocol |
| `openspec/specs` | the requirements each part implements |

## Project tooling

| Tool | Role here |
|---|---|
| [beads](https://github.com/gastownhall/beads) (`bd`) | Issue tracker for agents: `bd ready` lists open work. |
| [OpenSpec](https://github.com/Fission-AI/OpenSpec) | Requirements in `openspec/specs/`; new behaviour starts as a change proposal in `openspec/changes/`. |
| [CodeGraph](https://github.com/colbymchenry/codegraph) | Local code graph for agents (`codegraph init .`; `.codegraph/` is gitignored). |
| [Orca](https://github.com/stablyai/orca) | Runs coding agents in parallel worktrees; configured by `orca.yaml`. |

PR titles are [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`, `ci:`, `chore:`, ...): squash merges use them as commit messages, and the release PR builds the version bump and `CHANGELOG.md` from them ([docs/releasing.md](docs/releasing.md)).

Agent configuration is committed: `.mcp.json` and `.codex/config.toml` wire up the CodeGraph MCP server, `.claude/settings.json` primes beads at session start, OpenSpec skills are in `.claude/skills` and `.agents/skills`. [AGENTS.md](AGENTS.md) has the workflow, and [SECURITY.md](SECURITY.md) the threat model.

## Code from other projects

Code copied from finalrun-agent or google/artemis (both Apache-2.0) keeps its copyright header and adds `Modified by apollo-run`. Do not copy from artemis `third_party/mobile_use`. `npm run check:attribution` checks the headers.
