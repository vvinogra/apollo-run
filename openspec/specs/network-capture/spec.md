# network-capture Specification

## Purpose

Network capture (`apollo-run run --capture-network`) records each Android test attempt's HTTP(S) traffic through a per-test mitmdump into a redacted `network.har` artifact, summarised in the report's Network panel. It checks mitmdump before any device is leased, never leaks the run's CA key or unredacted traffic, resets the device proxy however the test ends, and reports an incomplete capture as a `network` problem without changing the test's status.

## Requirements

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

### Requirement: Redacted capture
The HAR SHALL NOT contain credentials or vault secret values: auth and cookie headers SHALL be masked and secret values replaced with their placeholders before the file is written.

#### Scenario: Bearer token
- **WHEN** a request carries `Authorization: Bearer abc`
- **THEN** the artifact shows the header with a masked value

#### Scenario: Token in a response body
- **WHEN** a JSON response holds `"access_token": "xyz"`
- **THEN** the artifact shows the key with a masked value

#### Scenario: Secret in a query string
- **WHEN** a URL contains the value of `${secrets.api_key}`
- **THEN** the artifact shows `${secrets.api_key}` in its place

### Requirement: Proxy cleanup
The device proxy setting and port reverse SHALL be removed when the test ends, fails or is interrupted, and a stale setting from a crashed run SHALL be reset when the device is leased.

#### Scenario: Test aborted
- **WHEN** a test is cancelled mid-run
- **THEN** `http_proxy` is reset to `:0` and the reverse is removed

### Requirement: Network panel in the report
The web report SHALL show, for an attempt that ran with capture, the number of requests and failed requests, the slowest requests, the requests per host and a link to download the redacted HAR, with every value rendered as text.

#### Scenario: Summary shown
- **WHEN** a test's result has a capture of 3 requests, 2 of them failed
- **THEN** its page shows a Network panel with "Requests 3", "Failed 2", the slowest requests and a link to `network.har`

#### Scenario: HAR served as JSON
- **WHEN** the report server is asked for a test's `network.har`
- **THEN** it serves the file as `application/json`
