# appolo-run

AI agentic QA testing for Android and iOS apps. Write tests in plain language, let an LLM agent drive real devices, and get results you can trust in CI.

> Status: scaffold. The roadmap is written as OpenSpec changes in `openspec/changes/` and tracked as beads (`bd ready`). Nothing runs yet.

## Why another tool

appolo-run combines the best of two Apache-2.0 projects and fixes what both are missing:

- From **finalrun-agent**: YAML tests, native Android and iOS gRPC drivers, video-synced reports, secret placeholders, coding-agent skills.
- From **google/artemis**: Flash and Pro agent profiles, pre-action validation, an independent verdict, context compression, an MCP server, a device pool.
- New: deterministic assertions, record and replay with self-healing, time and cost budgets, JUnit and correct exit codes, sharding, host-agent mode (your IDE agent drives, no API key), provider-neutral models, secure defaults.

The full comparison is in [docs/plan.md](docs/plan.md).

## A test

```yaml
name: Log in with a valid account
tags: [smoke, auth]
timeout_s: 180
max_cost_usd: 0.30
steps:
  - Tap "Sign in"
  - Enter ${secrets.email} in the email field
  - Enter ${secrets.password} in the password field
  - Tap "Continue"
  - assert:
      visible: "Home"
expected_state:
  - The home screen greets the signed-in user by first name
```

## CI

`appolo run` writes `junit.xml`, `summary.md` and `summary.json` and exits 0 (passed), 1 (a test failed) or 2 (config or infrastructure error). Test paths, `--suite <name|file>` (a name in `.appolo/suites`, or a suite file path relative to the current directory), `--tag` and `--exclude-tag` select what runs; `appolo --help` lists every flag. [examples/ci](examples/ci/README.md) has a GitHub Actions workflow for an Android emulator and explains artifacts, retries, `--strict` and sharding. With `--record-video` each test attempt's screen is recorded next to its events, and the report viewer (`@appolo/report-web`) plays it in step with the steps. A test that uses secrets is not recorded, and a video is left out once the attempt's events show a secret; remembered values (`${memory.x}`) do not stop a recording, but an attempt whose screenshot showed one before it was remembered keeps no video ([packages/cli](packages/cli/README.md)).

## Coding agents

`appolo mcp install --client claude-code` (or `codex`, `cursor`, `vscode`, `windsurf`, `gemini`) adds the appolo MCP server to your agent's user config, and `--with-skills` adds the [skills](skills/) for writing, running and fixing tests. Run it from a checkout of this repository after `npm run build`: the entry points at this machine's node and the checkout, so keep it out of committed project files (`--scope project` warns). See [packages/mcp/README.md](packages/mcp/README.md#install).

**Not on npm.** The appolo packages are not published, and the `@appolo` scope on the npm registry belongs to an unrelated project. Never install `@appolo/*` (or `npx @appolo/...`) from the registry: build from a checkout. Every workspace package is `"private": true`, and CI checks it.

## Developer setup

Requirements: Node 22.12+, Android SDK (adb), Xcode for iOS.

```bash
npm ci
# Project tooling (install once per machine)
npm i -g @beads/bd @fission-ai/openspec @colbymchenry/codegraph
codegraph init .        # build the local code graph (.codegraph/ is gitignored)
bd ready                # what to work on next
openspec list           # planned changes
```

Agent configuration is committed: `.mcp.json` and `.codex/config.toml` wire up the CodeGraph MCP server, `.claude/settings.json` primes beads at session start, OpenSpec skills are in `.claude/skills` and `.agents/skills`, and `orca.yaml` sets up every [Orca](https://orca.dev) worktree.

## Tooling

| Tool | Role here |
|---|---|
| [beads](https://github.com/gastownhall/beads) (`bd`) | Dependency-aware issue graph for agents. Every roadmap item is a bead. |
| [OpenSpec](https://github.com/Fission-AI/OpenSpec) | Specs and change proposals in `openspec/`. Plan before code. |
| [CodeGraph](https://github.com/colbymchenry/codegraph) | Local code knowledge graph exposed to agents over MCP. |
| [Orca](https://github.com/stablyai/orca) | Runs many coding agents in parallel worktrees; configured by `orca.yaml`. |

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
