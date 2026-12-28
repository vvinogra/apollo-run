## ADDED Requirements

### Requirement: Location mocking failures are reported
On Android, `set_location` SHALL fail with `DriverActionError` when the device did not accept the mock location, naming the reason, and SHALL NOT report success.

#### Scenario: Mock location not allowed
- **WHEN** the driver app is not allowed to mock locations and a test sets a location
- **THEN** the action fails and says the driver could not be allowed to mock locations

#### Scenario: Mocking allowed
- **WHEN** the driver app is allowed to mock locations
- **THEN** the action succeeds after the first mock location was posted

### Requirement: No unimplemented clipboard calls
The driver protocol SHALL NOT declare a clipboard call, since no driver implements one.

#### Scenario: Protocol
- **WHEN** `proto/apollo/driver.proto` is read
- **THEN** it declares neither `CopyText` nor `PasteText`
