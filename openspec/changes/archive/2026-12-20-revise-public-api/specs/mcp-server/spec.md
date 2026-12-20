## ADDED Requirements

### Requirement: Tool error codes
Every failed tool call SHALL be an MCP tool error whose text starts with one code and a colon: `invalid`, `not_found`, `not_allowed`, `busy`, `no_device`, `unavailable`, `refused` or `failed` (anything else). The server instructions SHALL list the codes and what each asks of the agent.

#### Scenario: Device used by a run
- **WHEN** the agent acquires a device that a run of the server is using
- **THEN** the call fails with text starting `busy:` and naming the run tools to wait or stop it

#### Scenario: Policy refusal
- **WHEN** an action needs an opt-in the user did not give
- **THEN** the call fails with text starting `not_allowed:` and nothing is performed

#### Scenario: Unknown run
- **WHEN** get_run names a run the server does not have
- **THEN** the call fails with text starting `not_found:`

### Requirement: Tool interface version
`version` SHALL return `apiVersion`, a number that changes only when a tool is renamed or removed or an argument or result field changes incompatibly. It SHALL be 2 from apollo-run 0.2.0.

#### Scenario: Skill checks the interface
- **WHEN** an agent calls version
- **THEN** the result holds apiVersion 2 next to the package version

### Requirement: Uniform host tool arguments
Host tools SHALL name the same idea the same way: the device to use is `device`; a cap on returned items is `limit`; a duration in seconds ends in `S`; where to start reading is `since` with `session`, `last_act` or `last_read` (since the previous call of the same tool) for both `logs` and `network`. A host tool that succeeds with something to report SHALL list it in `warnings`.

#### Scenario: Requests since the last read
- **WHEN** the agent calls network, the app makes one more request, and the agent calls network with since last_read
- **THEN** only that request is returned

#### Scenario: Old argument name
- **WHEN** the agent calls logs with maxLines
- **THEN** the call is an input validation error
