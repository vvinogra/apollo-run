## ADDED Requirements

### Requirement: Tool names
Every tool name SHALL be lower snake_case of two or more words, start with a verb and say what the tool acts on, so that it stays clear next to other servers' tools without the server's name: `get_app_logs`, not `logs`. The tools SHALL be the two always-on tools and the tools of the three tool groups, and no other.

#### Scenario: Names say what they act on
- **WHEN** a host lists the tools
- **THEN** every name has at least two words, starts with a verb, and is `get_server_info`, `diagnose_setup` or a tool of a group

### Requirement: Retired tool names
The names twelve tools had before apiVersion 4 SHALL NOT be registered, under their own name or as an alias: `version` (now `get_server_info`), `diagnose` (`diagnose_setup`), `observe` (`observe_device`), `act` (`act_on_device`), `wait_for` (`wait_for_condition`), `ui_tree` (`get_ui_tree`), `logs` (`get_app_logs`), `network` (`get_network_requests`), `network_fault` (`set_network_faults`), `app_state` (`get_app_state`), `perf` (`get_app_performance`) and `record` (`record_screen`).

#### Scenario: Retired name
- **WHEN** a host calls `observe` (now `observe_device`), or any other name that was replaced
- **THEN** the call fails as an unknown tool and nothing runs

### Requirement: Texts name only registered tools
Every text that points at a tool SHALL name a registered tool: titles, descriptions, argument descriptions, errors, hints, the server instructions, the skills, the docs and the specs. A test SHALL fail when one names a tool that is not registered, saying the name and where it is. An identifier that looks like a tool name and is none SHALL be on that test's explicit list.

#### Scenario: Stale name in a text
- **WHEN** a description, an error text, the server instructions, a skill or a doc page names a tool that is not registered
- **THEN** the name test fails, saying the name and where it is

### Requirement: Tool groups
`get_server_info` and `diagnose_setup` SHALL always be exposed; the other tools form three groups: `tests` (`list_tests`, `run_tests`, `get_run`, `stop_run`, `inspect_trace`), `device` (`list_devices`, `acquire_device`, `observe_device`, `act_on_device`, `wait_for_condition`, `get_ui_tree`, `install_app`, `save_as_test`, `release_device`) and `debug` (`get_app_logs`, `get_network_requests`, `set_network_faults`, `get_app_state`, `get_app_performance`, `record_screen`, `export_bug_report`).

#### Scenario: Default
- **WHEN** the server starts with no group selection
- **THEN** `tools/list` holds all 23 tools: the two always-on tools, then the tests, device and debug groups

### Requirement: Tool group selection
The user SHALL choose the tool groups when the server starts, and every group SHALL be enabled by default. `debug` SHALL need `device`: a selection with `debug` and without `device` SHALL be refused. A tool outside the enabled groups SHALL NOT be registered. The tool list SHALL stay the same for the life of the server process, and the server SHALL NOT announce a changed tool list.

#### Scenario: Tests only
- **WHEN** the server starts with the `tests` group alone
- **THEN** `tools/list` holds exactly `get_server_info`, `diagnose_setup` and the five tools of the tests group

#### Scenario: Tool of a disabled group
- **WHEN** the server runs with the `tests` group alone and a host calls `acquire_device`
- **THEN** the call fails as an unknown tool and no device is leased

#### Scenario: Debug without device
- **WHEN** the selection is `debug`, or `tests` and `debug`
- **THEN** it is refused, saying that debug needs device and what to write instead

### Requirement: Text follows the enabled groups
What the server says SHALL fit the tools it exposes. The server instructions SHALL describe only the enabled groups and, when a group is disabled, SHALL say in one sentence which groups are off and that the user enables them with `--tools` in the server's entry. No title, description or argument description of an exposed tool, and no part of the instructions, SHALL name a tool that is not exposed: a pointer at a tool of a disabled group SHALL be left out.

#### Scenario: Instructions of a narrowed server
- **WHEN** the server runs with the `tests` group alone
- **THEN** its instructions describe the run tools, name no device or debug tool, and say that the device and debug groups are off and that the user enables them with `--tools` in the server's entry

#### Scenario: No pointer at a missing tool
- **WHEN** a host lists the tools of any valid selection of groups
- **THEN** every tool that a title, a description, an argument description or the server instructions names is in the list

### Requirement: Server info reports the tool groups
`get_server_info` SHALL return `groups`, every group with its name, whether it is enabled and its tools, and `tools`, the names of the tools the server exposes.

#### Scenario: Server info reports the groups
- **WHEN** a host calls get_server_info on a server that runs with the `tests` and `device` groups
- **THEN** `groups` lists tests and device as enabled and debug as disabled, each with its tools, and `tools` holds the exposed names

### Requirement: Installer writes the tool groups
`apollo-run mcp install --tools <list>` SHALL write `--tools` with the selected groups into the entry's arguments for every client, and no `--tools` when every group is selected. Installing again with another selection SHALL update the entry. A selection that `mcp serve` refuses SHALL be refused before anything is written. `uninstall` SHALL remove the entry whatever its `--tools`.

#### Scenario: Narrowed entry
- **WHEN** the user runs install with `--tools tests`
- **THEN** the entry's arguments end the server command with `--tools tests`, and `--dry-run` shows the same without writing

#### Scenario: Another selection
- **WHEN** the entry holds `--tools tests` and the user installs again with `--tools tests,device`, or with no `--tools`
- **THEN** the entry is updated to that selection (no `--tools` for all groups) and every other byte of the file is unchanged

#### Scenario: Uninstall
- **WHEN** the entry holds `--tools tests` and the user runs uninstall
- **THEN** the entry is removed

## MODIFIED Requirements

### Requirement: Tool interface version
`get_server_info` SHALL return `apiVersion`, a number that changes only when a tool is renamed or removed or an argument or result field changes incompatibly. It SHALL be 4: twelve tools got names that say what they act on (`observe` is `observe_device`, `act` is `act_on_device`, and so on), with no alias for the old ones (3 was the automatic screenshot of `observe_device`; 2 was apollo-run 0.2.0).

#### Scenario: Skill checks the interface
- **WHEN** an agent calls get_server_info
- **THEN** the result holds apiVersion 4 next to the package version

### Requirement: Tool text budget
The name, description and input schema of the tools, as `tools/list` sends them, SHALL stay within a byte budget that a test checks: for the two always-on tools, for each tool group, for `act_on_device` alone, and for every valid selection of tool groups (all tools together being the widest one). Going over it SHALL fail the test with a message that says to shorten the text or to raise the ceiling on purpose. Output schemas SHALL carry no descriptions.

#### Scenario: Text over the budget
- **WHEN** the names, descriptions and input schemas of the always-on tools, of a group, or of act_on_device alone take more bytes than their ceiling
- **THEN** the budget test fails, saying the size, the ceiling and to shorten the text or raise the ceiling on purpose

#### Scenario: Output schemas
- **WHEN** a host lists the tools
- **THEN** no output schema holds a description

#### Scenario: Budget of a selection
- **WHEN** the tools of a valid selection of groups take more bytes than that selection's ceiling
- **THEN** the budget test fails, naming the selection, its size and its ceiling
