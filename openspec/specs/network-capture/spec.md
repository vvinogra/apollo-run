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

### Requirement: An empty capture says why it may be empty
A capture through a proxy that holds no request, and is not reported incomplete or stopped, SHALL say that a request not
finished is not in it and that an app which ignores the system proxy is not seen, so that an empty list is not read as an
app that sent nothing.

#### Scenario: A run that recorded nothing
- **WHEN** a test ran with capture on in a run that was not cancelled, its capture is complete and it holds no request
- **THEN** the run warns once, naming the test, and its report's Network panel names both causes

#### Scenario: A host session that recorded nothing
- **WHEN** `get_network_requests` is called on an Android session that has recorded no request
- **THEN** its warnings say none may have finished yet, or the app may ignore the system proxy

### Requirement: iOS tests are announced before a capture run
A run or dry run with capture on and no run platform (no `--platform`, and no `--device` list that shares one platform)
SHALL warn before any test starts when a selected test can get an iOS device, naming up to three such tests, counting the
rest, and naming `--platform android`.

#### Scenario: A test for iOS only
- **WHEN** capture is on, no platform is given and a selected test runs on iOS only
- **THEN** a warning names it before the tests start

### Requirement: A port taken on the device
When the proxy port the capture picked is already in use on the device, the capture SHALL try another, at most three
times in all.

#### Scenario: The first port is taken
- **WHEN** `adb reverse` fails with "Address already in use" for the first port
- **THEN** mitmdump is started on another port, the device points at it and the test runs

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

### Requirement: An adb server on another computer is warned about
When a capture routes an Android device reached through an adb server on another computer, apollo-run SHALL warn that the app's requests to its own `localhost`, the ports `adb reverse` forwards included, go to the computer running apollo-run.

#### Scenario: A run
- **WHEN** `run --capture-network` starts a capture for a device of such a server
- **THEN** stderr holds that warning once for the run

#### Scenario: A host session
- **WHEN** `acquire_device` with `captureNetwork` leases a device of such a server
- **THEN** its result, and each `get_network_requests` result of the session, holds that warning

#### Scenario: A local adb server
- **WHEN** adb's server is on this computer
- **THEN** there is no such warning

### Requirement: Which adb servers are on another computer
A server SHALL count as on another computer when what `adb` goes by is not this computer. Without `-H` and `-P` that is `ADB_SERVER_SOCKET`, if set, unless it is a loopback `tcp:` address (`0.0.0.0` included) or a Unix socket such as `localfilesystem:`. Otherwise it is a host that is not loopback, from `-H` or `ADB_SERVER_HOST`, else from `ANDROID_ADB_SERVER_ADDRESS`. For such a server a capture SHALL make no `adb forward`.

#### Scenario: A server named by ANDROID_ADB_SERVER_ADDRESS
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and neither `-H` nor `ADB_SERVER_SOCKET` is given
- **THEN** apollo-run treats the server as on another computer

#### Scenario: ADB_SERVER_SOCKET without -P
- **WHEN** `ADB_SERVER_SOCKET` names a loopback `tcp:` address and neither `-H` nor `-P` is given
- **THEN** `ANDROID_ADB_SERVER_ADDRESS` is not read

#### Scenario: ADB_SERVER_SOCKET passed over
- **WHEN** `ADB_SERVER_SOCKET` names another computer, `ANDROID_ADB_SERVER_PORT` is set and no host is named
- **THEN** apollo-run treats the server as on this computer, as `adb` uses the local one

#### Scenario: A socket on 0.0.0.0
- **WHEN** `ADB_SERVER_SOCKET` is `tcp:0.0.0.0:5037` and neither `-H` nor `-P` is given
- **THEN** apollo-run treats the server as on this computer

#### Scenario: A Unix socket
- **WHEN** `ADB_SERVER_SOCKET` is `localfilesystem:/tmp/adb.sock` and neither `-H` nor `-P` is given
- **THEN** apollo-run treats the server as on this computer

### Requirement: This computer however its address is written
A host SHALL count as this computer when it is `localhost` in any case, with or without a final dot, or any way of writing an address in `127.0.0.0/8`, `::1` or `0.0.0.0`, whether `-H`, `ADB_SERVER_HOST`, `ANDROID_ADB_SERVER_ADDRESS` or a `tcp:` socket names it.

#### Scenario: A short loopback address
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` is `127.1`
- **THEN** apollo-run treats the server as on this computer

#### Scenario: A name that only starts like loopback
- **WHEN** the host is `127.example.com` or `localhost.example.com`
- **THEN** apollo-run treats the server as on another computer
