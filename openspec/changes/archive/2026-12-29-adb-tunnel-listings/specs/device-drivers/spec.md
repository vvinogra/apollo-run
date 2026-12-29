## ADDED Requirements

### Requirement: A listing finds out a tunneled adb server
A listing made to tell a user of the devices SHALL forward a port adb chooses on one ready device of a server that counts as local, try it on this computer and remove the forward. The server SHALL count as tunneled only when the port refuses a connection while the server still lists the forward. A listing made to lease SHALL NOT do this.

#### Scenario: A server on this computer
- **WHEN** the forwarded port accepts a connection
- **THEN** the server is not counted as tunneled and the forward is removed

#### Scenario: In doubt
- **WHEN** the forward fails, or the server no longer lists it
- **THEN** the server is not counted as tunneled

#### Scenario: A check that was killed
- **WHEN** a forward of an earlier check is left and its process is gone
- **THEN** the next check removes it, and no other forward

## MODIFIED Requirements

### Requirement: The driver's forwarded port is reached on this computer
apollo-run SHALL connect to the Android driver on `127.0.0.1`, never through an HTTP proxy. When the driver does not answer and the adb server counts as on another computer, or lists that forward while nothing listens on the port here (a tunneled server), the error SHALL say first to run apollo-run where the server runs, then that `adb forward` opened its port elsewhere.

#### Scenario: Nothing answers behind a server on another computer
- **WHEN** `ADB_SERVER_HOST` is `10.0.0.2` and nothing answers on the driver's port
- **THEN** the error names that computer, the port and `127.0.0.1`

#### Scenario: A tunneled server
- **WHEN** the server counts as local, lists the forward, and nothing listens on its port here
- **THEN** the error says the server seems to be reached through a tunnel, and to run apollo-run where it runs

#### Scenario: A message cut at 200 characters
- **WHEN** such an error is shown in a progress line or in `summary.md`
- **THEN** what to do is in the part shown

#### Scenario: A proxy in the environment
- **WHEN** `http_proxy` is set
- **THEN** the driver is still reached directly
