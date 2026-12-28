# network-capture Specification

## Purpose

Network capture (`apollo-run run --capture-network`) records each Android test attempt's plain HTTP traffic (HTTPS passes through unrecorded) through mitmdump into a redacted `network.har` artifact, summarised in the report's Network panel. It checks mitmdump before any device is leased, never leaks the run's CA key or unredacted traffic, resets the device proxy however the test ends, and reports an incomplete capture as a `network` problem without changing the test's status.

## Requirements

### Requirement: HAR per test
With network capture on, each test SHALL produce a `network.har` artifact holding the requests the test's devices made through the proxy during that test. On an Android device those are the requests sent as plain HTTP: HTTPS is not recorded (see "HTTPS is left alone on Android").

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

### Requirement: HTTPS is left alone on Android
No Android device trusts the certificate apollo makes for a capture, so on Android the capture SHALL NOT decrypt TLS: a TLS connection SHALL pass through the proxy unchanged, and the app's HTTPS SHALL work as it does without capture. The run SHALL warn that HTTPS is not captured, and a test whose device made TLS connections SHALL say how many per server, in its result and in the report's Network panel. This is not a capture problem: it changes neither the test's status nor the exit code.

#### Scenario: HTTPS request during capture
- **WHEN** an Android app requests `https://api.example.com/me` during a test with capture on
- **THEN** the app receives the server's own certificate and response, `network.har` has no entry for it, and the test's result lists `api.example.com:443` as not captured

#### Scenario: Warning at the start of a run
- **WHEN** `apollo-run run --capture-network` starts
- **THEN** stderr carries one warning saying HTTPS is not captured on Android

#### Scenario: Only HTTPS traffic
- **WHEN** a test's app made only HTTPS requests
- **THEN** the run exits as it would without capture, and the Network panel says HTTPS was not captured instead of saying only that nothing went through the proxy

### Requirement: Capture starts whatever mitmdump's output does
Readiness SHALL be decided by a signal from inside the mitmdump process that its proxy server listens on the capture's port, not by when its log output arrives, and SHALL still refuse a port another program holds.

#### Scenario: Buffered output
- **WHEN** mitmdump listens but keeps its log lines buffered until it exits
- **THEN** the capture starts

#### Scenario: Port taken by another program
- **WHEN** another program listens on the chosen port and mitmdump cannot
- **THEN** the capture does not start on that port

### Requirement: Multi-device capture
With network capture on, a multi-device test SHALL capture the traffic of every Android device of the test into that test's `network.har`, each entry naming its device's role. A device of the test that cannot be captured SHALL be named in the test's result.

#### Scenario: Two Android devices
- **WHEN** a test with roles alice and bob runs with capture on and both apps make a plain HTTP request
- **THEN** `network.har` holds both requests, one marked alice and one marked bob, and both devices' proxies are reset when the test ends

#### Scenario: A role on iOS
- **WHEN** a test's first role is on Android and its second on an iOS simulator
- **THEN** the Android device is captured and the result says the second role's traffic was not captured
