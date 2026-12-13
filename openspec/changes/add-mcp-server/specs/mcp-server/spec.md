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
The MCP server SHALL expose tools to start a run, poll it, stop it and read its trace.

#### Scenario: Agent runs a test
- **WHEN** the agent calls run_test
- **THEN** it gets a run id and can poll status until done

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
