## ADDED Requirements

### Requirement: MCP tool groups flag
`apollo-run mcp serve` and `apollo-run mcp install` SHALL take `--tools <list>`: a comma-separated list of the tool groups `tests`, `device` and `debug`, or `all` (the default), repeatable. An unknown group, an empty list, or `debug` without `device` SHALL be a usage error (exit code 2) in the CLI's error style that lists the valid groups, before the server starts or anything is written. The help pages of both subcommands SHALL document the flag, name every group and show an example.

#### Scenario: Serve a selection
- **WHEN** the user runs `apollo-run mcp serve --tools tests`
- **THEN** the server on stdio lists exactly the two always-on tools and the tests group

#### Scenario: Repeated and combined
- **WHEN** the user passes `--tools tests --tools device`, or `--tools tests,device`
- **THEN** both name the same selection

#### Scenario: Unknown group
- **WHEN** the user runs `apollo-run mcp serve --tools devices`
- **THEN** the command prints `apollo-run mcp serve:` with the unknown group, the closest valid one and the list of groups, exits 2 and starts no server

#### Scenario: Help names the groups
- **WHEN** the user runs `apollo-run mcp serve --help` or `apollo-run mcp install --help`
- **THEN** the page documents `--tools` with every group and an example
