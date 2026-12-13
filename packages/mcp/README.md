# @appolo/mcp

The appolo-run MCP server. A coding agent (Claude Code, Codex, Cursor, ...) starts it over stdio
and calls its tools to run, inspect and fix mobile tests. Requirements:
`openspec/changes/add-mcp-server/specs/mcp-server/spec.md`.

## Run

The host starts `appolo-mcp` (`dist/bin.js`) in the project directory. The server finds the appolo
workspace upward from there, as `appolo run` does (the nearest `.appolo/` or `appolo.config.yaml`).

```json
{ "mcpServers": { "appolo": { "command": "appolo-mcp" } } }
```

It serves the 2025 protocol (`initialize`) and 2026-07-28 from the same tools. It exits 0 when the
host goes away: stdin closes or fails, stdout breaks (`EPIPE`), or the connection closes itself (a
line over the 10 MiB limit). It exits 129 on SIGHUP (the terminal or session went away), 130 on
SIGINT and 143 on SIGTERM. Shutdown aborts every running tool's signal, then waits up to 5 s for
those calls to finish their cleanup before it exits; calls that arrive meanwhile are refused. A
second signal exits at once. A write to a closed stdout or stderr is never a crash: logs stop and
the shutdown above runs. An uncaught exception or unhandled rejection is logged to stderr
(redacted) and always exits 1, within a second: it aborts every running tool's signal first, so
their abort listeners run, but does not wait for their cleanup.

## Tools

| Tool | Does | Hints |
| --- | --- | --- |
| `version` | Server and Node.js version, tool names, the workspace found (or why none was) | read-only, idempotent, closed-world |

Planned (later beads): `run_test`, `run_suite`, `get_run`, `stop_run`, `inspect_trace`,
`diagnose`, `generate_test`, and host-agent `observe` / `act` (no API key needed).

### Adding a tool

Write it with `defineTool` (`src/tools/<name>.ts`) and append it to `BUILTIN_TOOLS`
(`src/tools/index.ts`). The registry (`src/registry.ts`) then:

- registers `input` strict: unknown keys and wrong types are a tool error before `run` is called.
  The top level is made strict for you; a nested object must be `z.strictObject(...)`, or
  registration fails and names its path;
- requires `input` and `output` to convert to JSON Schema, as `tools/list` does (no transforms in
  `output`, no dates; a recursive schema goes through one shared `z.lazy`);
- redacts every string value of the result first, then validates it against `output` and drops
  keys `output` does not declare. Keys are never renamed: a key with a secret in it, or a result
  that no longer matches `output` once its secrets are masked, is a generic tool error (the details,
  redacted, go to stderr);
- turns a thrown error into `isError` with a redacted message (never a stack), logged to stderr;
- passes `ctx.signal`, aborted when the client cancels the call or the server shuts down. At
  shutdown the process waits for `run` to settle (at most 5 s), so clean up after the abort, then
  return or throw;
- passes `ctx.addSecret(value)`: a secret the tool loads (from the workspace's secrets file, say) is
  masked from then on in every result, error and log line.

Names are lower snake case. All four hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
`openWorldHint`) are required, so every tool states what it changes.

## Trust model

- **Who can call tools.** Only the host agent that started the process: stdio, no network
  listener, no auth. The caller is a local process running as the same OS user with the same
  rights. A remote HTTP transport is out of scope until it has authentication.
- **Arguments are untrusted.** A model chooses them. Every tool validates its input with zod
  (strict objects; at most 10,000 array elements and object members per call). Tools that take
  paths will confine them to the workspace (`safeJoin`); processes are spawned with argument
  arrays, never shell strings, and device commands go through the adb allowlist
  (`@appolo/security`).
- **Gating.** Today's only tool is read-only. Tools that run tests, drive a device or spend model
  budget will declare `destructiveHint` / `openWorldHint` so hosts ask the user first, and will be
  gated further (opt-in and budget caps) in their own beads. Hints are not a security boundary.
- **Secrets.** Tools never return env or secret values, and results are filtered to their declared
  schema. Every string of a tool result, tool error text and stderr logs (crashes included) pass
  through one redactor. It masks the values (8 chars or more) of credential-like env vars: names
  containing `KEY`, `TOKEN`, `SECRET`, `PASS`, `PWD`, `AUTH`, `SESSION`, `COOKIE`, `PRIVATE`,
  `CREDENTIAL`, `DSN`, or a `PAT` word (`GITHUB_PAT`), but not `PWD`, `OLDPWD`, `*_PATH`,
  `GIT_AUTHOR_*` or `GIT_CONFIG_KEY_<n>`. It also masks the password of any `scheme://user:password@`
  URL, in any text (the password never runs past `"`, `,`, whitespace or `/`, so JSON and lists
  around it stay intact; the match is linear in the text's length) and, taken from any env var's
  URL value, wherever it appears. Tools add
  secrets learned at runtime with `ctx.addSecret(value)` (8 chars or more, like env values).
- **stdout is the protocol.** Only JSON-RPC goes to stdout. Logs go to stderr, `console.*` is
  rerouted to stderr, and the SDK's own diagnostics are sent to stderr.

## Design notes

- SDK: `@modelcontextprotocol/server` v2, the stable line that replaces `@modelcontextprotocol/sdk`
  (v1 is in maintenance and does not implement the 2026-07-28 spec). `serveStdio` picks the protocol
  era per connection and builds the server with `createServer`. `@modelcontextprotocol/client` is a
  dev dependency, for tests only.
- The tool set follows the ideas of artemis's MCP server (run, manage, device state, inspect trace,
  diagnose). It is written from scratch in TypeScript; no artemis code is used.
