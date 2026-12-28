# Spec Delta

## ADDED Requirements

### Requirement: The computer stays reachable from an emulator
While an Android emulator's traffic goes through the capture proxy, a request to `10.0.2.2`, or to a name whose first address is `10.0.2.2`, SHALL reach the server on the computer that runs the emulator, as it does without capture, and `network.har` SHALL record the address the app used. On a physical device the capture SHALL leave `10.0.2.2` as it is.

#### Scenario: Dev server over HTTP
- **WHEN** an emulator app requests `http://10.0.2.2:3000/me` during a test with capture on
- **THEN** the computer's server on port 3000 answers, and `network.har` holds `http://10.0.2.2:3000/me` with its status

#### Scenario: Dev server over HTTPS
- **WHEN** the app requests `https://10.0.2.2:3443/me`
- **THEN** the TLS connection reaches the computer's server unchanged, and the test's result lists `10.0.2.2:3443` as not captured

#### Scenario: A name for the computer
- **WHEN** an emulator app requests `http://api.10.0.2.2.nip.io:3000/me` with capture on
- **THEN** the computer's server answers, and `network.har` keeps the name

#### Scenario: Physical device
- **WHEN** an app on a physical device requests `http://10.0.2.2:3000/me` with capture on
- **THEN** the proxy connects to `10.0.2.2`
