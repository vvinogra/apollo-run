## ADDED Requirements

### Requirement: Report command
`apollo-run report [dir]` SHALL serve the artifacts dir `dir` (default `./artifacts`, relative to the current directory) with the local report server, print the URL to open with its token, and keep serving until SIGINT or SIGTERM, then close the server and exit 0. `--port <n>` SHALL pick the port, 1 to 65535; without it a free port is used. A missing dir, a bad port, more than one dir, an unknown option or a server that fails to start SHALL exit 2 with a message and serve nothing.

#### Scenario: Open the last run
- **WHEN** the user runs `apollo-run report` in a directory with `./artifacts`
- **THEN** the URL of the viewer for `./artifacts` is printed and the viewer serves until Ctrl-C

#### Scenario: No run yet
- **WHEN** the user runs `apollo-run report` where no `./artifacts` dir exists
- **THEN** it exits 2 and says to run `apollo-run run` first or name the artifacts dir
