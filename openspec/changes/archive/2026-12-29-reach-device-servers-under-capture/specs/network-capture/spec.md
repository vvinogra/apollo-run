# Spec Delta

## ADDED Requirements

### Requirement: The device's own servers stay reachable
While an Android device's traffic goes through the capture proxy and adb's server is on this computer, a request for the device's own loopback at a port that `adb reverse` did not forward when the capture started SHALL reach that port of the device, over an `adb forward` removed with the device proxy, and SHALL be recorded as asked. A request that cannot reach the device SHALL fail; it SHALL NOT go to the computer.

#### Scenario: A server on the device
- **WHEN** a server listens on port 3000 of the device, no forward exists for that port, and the app requests `http://localhost:3000/me` during a test with capture on
- **THEN** the device's server answers, and `network.har` holds `http://localhost:3000/me` with its status

#### Scenario: A forward added during the capture
- **WHEN** `adb reverse tcp:3000 tcp:8081` is run after the capture started and the app requests `http://localhost:3000/me`
- **THEN** the computer's server on port 8081 answers, and the request is recorded

#### Scenario: An adb server on another computer
- **WHEN** adb's server runs on another computer and the app requests `http://localhost:3000/me` with no forward of that port
- **THEN** the proxy connects to port 3000 of this computer

#### Scenario: Capture ends
- **WHEN** the test ends, fails or is interrupted
- **THEN** the `adb forward` entries the capture made are removed

#### Scenario: The forward cannot be made
- **WHEN** `adb forward` fails
- **THEN** the app's request fails, and no server of the computer receives it

## MODIFIED Requirements

### Requirement: Reversed ports stay reachable
While an Android device's traffic goes through the capture proxy, a request for the device's own loopback (`localhost`, `127.x`, `::1`, `0.0.0.0`, or a name with no other addresses whose first label is not the computer's) at a port `adb reverse` forwards to the computer SHALL reach the port that forward named when the capture started, and `network.har` SHALL record the address and port the app used.

#### Scenario: A forward to another port
- **WHEN** the device has `adb reverse tcp:3000 tcp:8081` and the app requests `http://localhost:3000/me` during a test with capture on
- **THEN** the computer's server on port 8081 answers, and `network.har` holds `http://localhost:3000/me` with its status

#### Scenario: A forward to the same port
- **WHEN** the device has `adb reverse tcp:3000 tcp:3000` and the app requests `http://localhost:3000/me`
- **THEN** the computer's server on port 3000 answers, and `network.har` holds `http://localhost:3000/me`

#### Scenario: Another server at the port over IPv6
- **WHEN** servers listen on 127.0.0.1 and on ::1 at a reversed port
- **THEN** the one on 127.0.0.1 answers, as it does without capture

#### Scenario: HTTPS over a forward
- **WHEN** the app requests `https://localhost:3000/me` with a forward of port 3000
- **THEN** the TLS connection reaches the computer's server unchanged, and the test's result lists `localhost:3000` as not captured

#### Scenario: A port with no forward
- **WHEN** the app requests `http://localhost:4000/me` and the device forwards no port 4000
- **THEN** the request goes to port 4000 of the device, not to the computer's

#### Scenario: A name with other addresses too
- **WHEN** the app requests the computer by its own name (bare or `.local`) at port 3000, even where that name resolves to loopback on the computer
- **THEN** neither a forward of port 3000 nor the device's port 3000 applies

#### Scenario: Another host at a forwarded port
- **WHEN** the app requests `http://10.0.2.2:3000/me` or `http://example.com:3000/me` with the forward of port 3000
- **THEN** the forward does not apply
