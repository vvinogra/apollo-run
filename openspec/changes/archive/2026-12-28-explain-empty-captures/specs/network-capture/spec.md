## ADDED Requirements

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
