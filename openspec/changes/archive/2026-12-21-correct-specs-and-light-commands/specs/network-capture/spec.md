## MODIFIED Requirements

### Requirement: HAR per test
With network capture on, each test SHALL produce a `network.har` artifact holding the requests the device made through the proxy during that test.

#### Scenario: Request captured
- **WHEN** the app fetches `http://example.test/api` during a test with capture on
- **THEN** that test's `network.har` holds one entry for that URL with its status and timings

#### Scenario: mitmdump missing
- **WHEN** capture is on and `mitmdump` is not installed
- **THEN** the run fails before the first test with a message saying how to install it

#### Scenario: Capture cannot start
- **WHEN** capture is on and the test's device cannot route its traffic through the proxy (an iOS simulator) or the proxy cannot start
- **THEN** the test is an infrastructure error and none of its steps run

#### Scenario: Capture on an iOS-only run
- **WHEN** capture is on and the run is limited to iOS devices (`--platform ios`)
- **THEN** the run reports a config problem (exit code 2) before any device is leased, and no test runs

#### Scenario: HAR listed only when written
- **WHEN** a test's artifacts dir holds a `network.har` from an earlier run and this run's capture writes none
- **THEN** the old file is removed and the reports do not list a `network.har` for that test

#### Scenario: Capture incomplete
- **WHEN** mitmdump exits during a test
- **THEN** the test keeps its status, its result says the capture is incomplete, and the run reports a `network` problem (exit code 3)
