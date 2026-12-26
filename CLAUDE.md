# Project Instructions for AI Agents

This file provides instructions and context for AI coding agents working on this project.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:cdcea925 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for durable project facts — not per-tool memory files, which fragment across accounts; keep per-operator preferences in your harness's own memory

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/core-concepts/sync-concepts.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->


See AGENTS.md for the full workflow; the essentials are repeated here.

## How work flows in this repo

Four tools, one loop. Read this before changing anything.

1. **Find work with beads.** `bd ready` lists unblocked beads. Each roadmap epic maps to an OpenSpec change (`bd show <epic>` shows its `spec_id`). Claim with `bd update <id> --claim`.
2. **Read or write the spec with OpenSpec.** Requirements live in `openspec/specs/` (current truth) and `openspec/changes/<name>/` (proposed). New behaviour starts with `/openspec-propose`; implementation follows `/openspec-apply-change <name>`; when a change ships, `/openspec-archive-change <name>` merges its deltas into `openspec/specs/`. Run `npm run spec:validate` before committing.
3. **Understand code with CodeGraph.** Use the `codegraph_explore` MCP tool (or `codegraph explore "<question>"`) before grep. Use `codegraph impact <symbol>` before changing a public type and `codegraph affected <files>` to pick tests.
4. **Run agents in parallel with Orca.** `orca.yaml` installs deps, builds the code graph and primes beads in every new worktree. One bead per worktree; never two agents on the same bead.

When a bead is done: tests pass, `bd close <id>`, tick the task in the change's `tasks.md`.

## Build & Test

```bash
npm ci
npm run build
npm test
npm run spec:validate
```

## Architecture

- `packages/spec`: YAML test DSL, env files, secrets
- `packages/providers`: model routing per role, timeouts, cost
- `packages/devices`: `Driver` interface, Android and iOS adapters, device pool
- `packages/agent`: Flash and Pro profiles, planner, grounder, validator, verifier
- `packages/assertions`: selector engine and deterministic `assert:` evaluators (no model calls)
- `packages/otp`: TOTP and email inbox (Mailpit, Mailosaur) one-time codes
- `packages/network`: mitmdump capture per test, HAR redaction and the Network summary
- `packages/security`: process spawning without a shell, path containment, escaping, local HTTP auth, helper integrity
- `packages/replay`: action and selector cache
- `packages/runner`: budgets, retries, sharding, JUnit, exit codes
- `packages/cli`, `packages/mcp`, `packages/report-web`: user and agent surfaces
- `drivers/android`, `drivers/ios`, `proto/apollo`: native gRPC drivers

## Conventions

- Every LLM call takes an `AbortSignal` and is charged to a budget.
- Never build shell strings. Spawn processes with argument arrays; device commands go through the allowlist.
- Code copied from another project must be Apache-2.0 compatible, keeps any copyright header it has and adds `Modified by apollo-run`. Name source projects only in `docs/comparison.md`, never in code, skills or other docs.
- Assertions beat model verdicts: if an `assert:` fails, the test fails.
