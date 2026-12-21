## ADDED Requirements

### Requirement: Setup commands load only what they use
`apollo-run init` SHALL load the workspace code and the user config's path, not the runner, the device drivers or the model clients. `apollo-run mcp install` and `mcp uninstall` SHALL load the installer and the tool groups, which use only Node's own modules, not the MCP server, its SDK or the runner. `apollo-run mcp serve` SHALL load the server.

#### Scenario: init
- **WHEN** `apollo-run init` runs in a new project
- **THEN** it loads the CLI, the workspace code (with yaml and zod) and the module that names the user config's path, and no other module of the runner

#### Scenario: mcp install
- **WHEN** `apollo-run mcp install --client claude-code --tools tests --dry-run` runs
- **THEN** it loads the CLI, the installer and the tool groups, and no third-party package

#### Scenario: mcp uninstall
- **WHEN** `apollo-run mcp uninstall --client cursor --dry-run` runs
- **THEN** it loads the CLI and the installer, and no third-party package

#### Scenario: mcp serve
- **WHEN** `apollo-run mcp serve` starts
- **THEN** it loads the MCP server and its SDK
