# Spec Delta

## ADDED Requirements

### Requirement: Reversed ports stay reachable
While an Android device's traffic goes through the capture proxy, a request for the device's own loopback (`localhost`, a `127.x` address, `::1`, `0.0.0.0`, or a name that resolves to such addresses only and whose first label is not the computer's) at a port that `adb reverse` forwards to another port of the computer SHALL reach that port, and `network.har` SHALL record the address and port the app used. The forwards are those the device has when the capture starts.

#### Scenario: A forward to another port
- **WHEN** the device has `adb reverse tcp:3000 tcp:8081` and the app requests `http://localhost:3000/me` during a test with capture on
- **THEN** the computer's server on port 8081 answers, and `network.har` holds `http://localhost:3000/me` with its status

#### Scenario: HTTPS over a forward
- **WHEN** the app requests `https://localhost:3000/me` with the same forward
- **THEN** the TLS connection reaches the computer's server on port 8081 unchanged, and the test's result lists `localhost:3000` as not captured

#### Scenario: A port with no forward
- **WHEN** the app requests `http://localhost:4000/me` and the device forwards no port 4000
- **THEN** the proxy connects to port 4000 of the computer

#### Scenario: A name with other addresses too
- **WHEN** the app requests the computer by its own name (bare or `.local`) at port 3000, even where that name resolves to loopback on the computer
- **THEN** the forward does not apply

#### Scenario: Another host at a forwarded port
- **WHEN** the app requests `http://10.0.2.2:3000/me` or `http://example.com:3000/me` with the forward of port 3000
- **THEN** the forward does not apply
