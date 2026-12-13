## ADDED Requirements

### Requirement: HAR per test
With network capture on, each test SHALL produce a `network.har` artifact holding the requests the device made through the proxy during that test.

#### Scenario: Request captured
- **WHEN** the app fetches `http://example.test/api` during a test with capture on
- **THEN** that test's `network.har` holds one entry for that URL with its status and timings

#### Scenario: mitmdump missing
- **WHEN** capture is on and `mitmdump` is not installed
- **THEN** the run fails before the first test with a message saying how to install it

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
