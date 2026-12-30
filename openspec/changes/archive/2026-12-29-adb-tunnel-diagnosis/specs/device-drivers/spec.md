## MODIFIED Requirements

### Requirement: The driver's forwarded port is reached on this computer
apollo-run SHALL connect to the Android driver on `127.0.0.1`, never through an HTTP proxy. When the driver does not answer, the error SHALL say that `adb forward` opened its port elsewhere if the adb server counts as on another computer, or if it lists that forward while nothing listens on the port here (a tunneled server), and then to run apollo-run where the server runs.

#### Scenario: Nothing answers behind a server on another computer
- **WHEN** `ADB_SERVER_HOST` is `10.0.0.2` and nothing answers on the driver's port
- **THEN** the error names that computer, the port and `127.0.0.1`

#### Scenario: A tunneled server
- **WHEN** the server counts as local, lists the forward, and nothing listens on its port here
- **THEN** the error says the server seems to be reached through a tunnel, and to run apollo-run where it runs

#### Scenario: A proxy in the environment
- **WHEN** `http_proxy` is set
- **THEN** the driver is still reached directly
