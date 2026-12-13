## ADDED Requirements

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
