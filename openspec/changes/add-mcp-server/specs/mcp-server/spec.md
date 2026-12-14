## ADDED Requirements

### Requirement: Stdio server
The `appolo-mcp` bin SHALL serve MCP over stdio for the 2025 and 2026-07-28 protocol revisions, SHALL write only JSON-RPC messages to stdout, SHALL validate every tool's arguments with a schema that rejects unknown keys, SHALL NOT return secret values, and SHALL exit when stdin closes or on SIGHUP, SIGINT or SIGTERM.

#### Scenario: Host lists and calls tools
- **WHEN** a host starts `appolo-mcp` in a project and calls `version`
- **THEN** it gets the server version and the workspace root, and stdout carries nothing but JSON-RPC

#### Scenario: Unknown argument
- **WHEN** a tool is called with an argument it does not declare
- **THEN** the call returns a tool error and the tool does not run

#### Scenario: Host goes away
- **WHEN** the host closes the server's stdin, or exits so that all of the server's pipes close
- **THEN** the server aborts running tool calls, waits at most 5 seconds for them to finish their cleanup, and exits 0

### Requirement: Run from an agent
The MCP server SHALL expose tools to list the tests, start a run (`run_test`, `run_suite`, with the CLI's run options), poll it (`get_run`), stop it (`stop_run`) and read its trace. A run SHALL be the run `appolo run` makes, SHALL start in the background and return its run id at once, and SHALL report exit code, per-test verdicts, cost and an artifacts dir relative to the workspace, with no secret value.

#### Scenario: Agent runs a test
- **WHEN** the agent calls run_test
- **THEN** it gets a run id and can poll status until done

#### Scenario: Agent stops a run
- **WHEN** the agent calls stop_run for a running run
- **THEN** the current step finishes, no other test starts, the reports are written and the run ends cancelled

### Requirement: Run limits
Every run started from MCP SHALL have a run cost limit, by default the CLI's, and a call SHALL be refused when it asks for a higher limit than the user-level config allows. The server SHALL run one run at a time unless the user-level config allows more, SHALL share one device pool between runs, and at shutdown SHALL cancel its runs and release the pool.

#### Scenario: Cost limit over the cap
- **WHEN** run_test asks for a run cost limit above the server's limit
- **THEN** the call is a tool error and nothing runs

#### Scenario: Second run while one runs
- **WHEN** a run is running and the agent calls run_suite
- **THEN** the call is refused, naming the running run

#### Scenario: Server shuts down mid-run
- **WHEN** the host closes the server while a test runs
- **THEN** the run is cancelled, its device released and the pool shut down before the server exits

### Requirement: Server cost total
When the user-level config sets a cost total for the server, the runs of one server process SHALL NOT together be given more than it: a run's limit SHALL be lowered to what is left, and a call SHALL be refused when it asks for more than is left or nothing is left. Model calls in flight when a limit is reached are still charged, so a run MAY end over its limit and the runs over the total by as much.

#### Scenario: Server total used up
- **WHEN** the runs of the server have spent the total the user-level config sets and the agent calls run_test
- **THEN** the call is a tool error and nothing runs

### Requirement: Host-agent mode
`observe` SHALL return a screenshot and compact hierarchy and `act` SHALL perform one action, with no model configured.

#### Scenario: No API key
- **WHEN** no provider key is set
- **THEN** observe and act still work

### Requirement: Diagnose
`diagnose` SHALL check host tools, devices and drivers and return each problem with a fix.

#### Scenario: No adb
- **WHEN** adb is missing
- **THEN** diagnose says so and how to install it
