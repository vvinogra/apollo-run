## Why
Two things about the tool list get in a host agent's way before 1.0.

- **Names.** Seven tools are one generic word (`act`, `observe`, `logs`, `network`, `perf`, `record`, `version`) next to names that say what they act on (`run_tests`, `list_devices`, `install_app`). A client that shows tool names without the server's name puts `logs` or `network` beside another server's tools, where nothing says they are apollo's or what they read. Anthropic's guidance for agent tools and the MCP docs both ask for names that stay unambiguous among many servers' tools, in snake_case verb_noun.
- **Size.** All 23 tools load at once: about 36 KB of names, descriptions and input schemas (about 80 KB with output schemas). An agent that only runs YAML tests never calls the 16 device tools, and one that only drives a device never calls the run tools.

The user decided both: rename now as a clean break with no aliases (the project's rule since the 0.2.0 API revision), and keep every tool exposed by default, since the README's first-run flow uses the device tools, while letting the user narrow the list.

## What Changes
**Tool names (BREAKING).** Every tool name is snake_case verb_noun and says what it acts on without the server's name. Twelve tools are renamed; the old names are gone (a call to one is the protocol's unknown-tool error):

| Before | Now |
| --- | --- |
| `version` | `get_server_info` |
| `diagnose` | `diagnose_setup` |
| `observe` | `observe_device` |
| `act` | `act_on_device` |
| `wait_for` | `wait_for_condition` |
| `ui_tree` | `get_ui_tree` |
| `logs` | `get_app_logs` |
| `network` | `get_network_requests` |
| `network_fault` | `set_network_faults` |
| `app_state` | `get_app_state` |
| `perf` | `get_app_performance` |
| `record` | `record_screen` |

`list_tests`, `run_tests`, `get_run`, `stop_run`, `inspect_trace`, `list_devices`, `acquire_device`, `release_device`, `install_app`, `save_as_test` and `export_bug_report` keep their names. No argument or result field is renamed (`since: last_act` stays). Every text that points at a tool uses the new name: tool titles and descriptions, argument descriptions, errors, hints and `next` texts, the server instructions, the skills, the READMEs and the docs. `apiVersion` is 4.

**A test keeps stale names out.** It reads what a host loads (the server instructions and every tool's title, description and argument descriptions, for every valid selection of groups), this package's sources (errors, hints, `next` texts, comments), the CLI's MCP help, the skills, the docs, the READMEs, the specs and the benchmark's allowlist. In what a host loads, every snake_case identifier with an underscore must be a tool that selection exposes, or be on an explicit list of identifiers that are not tools. Elsewhere a name counts as a tool name when it is written `mcp__apollo__<name>` or starts with a verb tools start with (`get_`, `set_`, `run_`, ...), and must then be a registered tool or on the list. A retired one-word name (`observe`, `logs`) fails wherever it is written as a tool: in a code span, or next to "call" or "tool".

**Tool groups.** Three groups, and two tools that are always exposed:

- always: `get_server_info`, `diagnose_setup`
- `tests`: `list_tests`, `run_tests`, `get_run`, `stop_run`, `inspect_trace`
- `device`: `list_devices`, `acquire_device`, `observe_device`, `act_on_device`, `wait_for_condition`, `get_ui_tree`, `install_app`, `save_as_test`, `release_device`
- `debug`: `get_app_logs`, `get_network_requests`, `set_network_faults`, `get_app_state`, `get_app_performance`, `record_screen`, `export_bug_report`

`apollo-run mcp serve --tools <list>` takes a comma-separated list of groups (repeatable; `all`, the default, is every group). `apollo-run mcp install --tools <list>` writes the same flag into the entry it adds, for every client. A tool outside the enabled groups is not registered: it is absent from `tools/list`, and calling it is the protocol's unknown-tool error. The server instructions describe only the enabled groups and, when a group is off, say which and that the user enables it with `--tools` in the server's entry. `get_server_info` returns `groups`: each group with whether it is enabled and its tools.

**Help and docs.** The `mcp serve` and `mcp install` help pages document `--tools` with an example; `docs/mcp.md` gets a "Fewer tools" section with what each combination costs to load; the README's setup section says it in one sentence.

## Decisions
- **The mapping is the one the user gave.** No entry collides with another tool or misdescribes its tool, so none was changed.
- **`debug` needs `device`: `--tools debug` alone is a usage error.** Every debug tool takes a session that only `acquire_device` gives, so `debug` without `device` exposes seven tools that cannot be called. The alternative, `debug` silently adding `device`, makes the entry in the client's config say one thing while the server exposes another. The error says what to write: `--tools device,debug`. `mcp install` refuses the same list before it writes anything.
- **The list is fixed for the life of the process.** No tool is added or removed after start, and the server does not send `tools/list_changed`: several clients the installer targets do not refresh their tool list.
- **`install_app` and `save_as_test` are device tools, not debug ones.** The fix loop (change the code, rebuild, `install_app`, look again) and keeping a session as a test are what the device tools are for; `debug` holds the tools that look inside the app or bend its network.
- **A pointer at a tool of a group that is off is left out, not reworded for everyone.** Where a text of one group names a tool of another that can be off, the default list keeps the pointer and a narrowed one drops it: `list_devices` names `run_tests` and `save_as_test` says to run the test with `run_tests` only when the tests group is on; `diagnose_setup`'s `next` names `list_devices` only when the device group is on. Argument descriptions are fixed text in the schema, so those that crossed a group say the thing without the tool's name (`captureNetwork`, `install_app`'s `symbols`). Texts that can only be reached with both groups on keep their pointers: a device held by a run needs `run_tests`, a run blocked by a host session needs `acquire_device`. The refusal to type a secret names `run_tests` only when it is exposed.
- **`mcp install` is declarative about `--tools`.** The entry is what the command says: with `--tools tests` it gets `--tools tests`; without the flag (or with `all`) it gets none, also when the entry had one. The preview shows the argument that changes. `mcp uninstall` finds the entry by its name, whatever its arguments.
- **`all` is written as no flag.** An entry without `--tools` is what every install wrote before, so installing again with the default changes nothing.
- **Order in `tools/list`:** the two always-on tools, then `tests`, `device`, `debug`, each in the order above.

## Out of scope
- Argument and result field names, the action vocabulary of `act_on_device`, the YAML test DSL.
- Aliases or a deprecation period for the old names: the user chose a clean break.
- Loading tools on demand after start (`tools/list_changed`), a search tool, per-tool switches.
- Smaller output schemas (`$ref`s, or dropping some): with titles and annotations they are the 44 KB of the 80.5 KB `tools/list` result that is not names, descriptions and input schemas, and a separate change.
- Draft PR #128 (batch actions, on-device settle): it rebases on this.

## Impact
- Code: `packages/mcp` (tool definitions, the registry, the server instructions, the installer's entry), `packages/cli` (`mcp serve` and `mcp install` flags and help; `main.ts` passes the groups to the server process).
- Specs: `mcp-server`, `cli-setup`.
- Clients: an agent or allowlist that names an old tool (`mcp__apollo__observe`) must use the new name; skills installed with `--with-skills` need installing again. `benchmarks/androidworld/run_apollo.py` builds such an allowlist and is updated.
- Docs: `README.md`, `docs/`, the package READMEs, `skills/`.
- Comments that name a tool in `packages/devices`, `packages/network`, `packages/runner`, `packages/security` and `packages/cli/src/doctor-command.ts` use the new name; no code there changes.
