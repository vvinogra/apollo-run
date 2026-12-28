## ADDED Requirements

### Requirement: Agent names the project
A server started with `--choose-workspace` SHALL expose `set_workspace`, which takes the absolute path of a directory, and SHALL look for the apollo workspace upward from that directory and never from its own. Until a project is set, a tool that needs the project SHALL fail with text starting `refused:` that says to call `set_workspace`.

#### Scenario: Server started in a plugin's folder
- **WHEN** a client starts the server with `--choose-workspace` outside the project and the agent calls `set_workspace` with the project's path
- **THEN** `list_tests` lists that project's tests

#### Scenario: Project not set
- **WHEN** the agent calls `acquire_device` before `set_workspace`
- **THEN** the call fails, says to call `set_workspace`, and no device is leased

### Requirement: Limits of naming the project
The project SHALL NOT change while a run or a host session is active. A server started without `--choose-workspace` SHALL NOT expose `set_workspace`, and `--choose-workspace` with `--workspace` SHALL be a usage error.

#### Scenario: Session open
- **WHEN** a host session is open and the agent calls `set_workspace` with another project
- **THEN** the call fails with text starting `busy:` and the project stays

### Requirement: Plugin ZIP
Each release SHALL carry a Codex plugin ZIP that holds the MCP server, its npm dependencies with their licenses, and the device drivers, and starts the server with the user's own Node without downloading anything. Building it SHALL fail when the ZIP breaks a limit of OpenAI's plugin directory or lacks a driver.

#### Scenario: Unpacked on a machine with Node only
- **WHEN** the ZIP is unpacked where no npm package is installed and its MCP entry is started
- **THEN** the server answers and lists its tools
