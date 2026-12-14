# security Specification

## Purpose

The security baseline keeps the runner from being turned against the machine it runs on: processes are spawned with argument arrays and never through a shell (a lint rule enforces it), device commands go through an allowlist, run ids and artifact paths cannot leave the artifacts root, and every local HTTP surface binds to loopback and requires a per-session token.

## Requirements

### Requirement: No shell interpolation
The code SHALL NOT call a shell with interpolated input; a lint rule SHALL fail the build on `shell: true` or `exec(` with a template.

#### Scenario: Package name with `;`
- **WHEN** an app id contains `; rm -rf /`
- **THEN** the call fails as an invalid argument and nothing runs

### Requirement: Path safety
Run ids and artifact paths SHALL be validated so no read or write leaves the artifacts root.

#### Scenario: Traversal
- **WHEN** a run id is `../../etc`
- **THEN** it is rejected

### Requirement: Local HTTP auth
The report and any API server SHALL bind to 127.0.0.1 and require a per-session token.

#### Scenario: No token
- **WHEN** a request has no token
- **THEN** it gets 401
