## ADDED Requirements

### Requirement: Host session logs
A host session SHALL capture its device's log from acquire to release, when the driver can, into a private directory deleted at release. `logs` SHALL return the lines since the session began, the last act or the last `logs` call, by default only the session's app's; every app's lines SHALL need `leave-app` or `other-apps` in the user-level config's `allow:`. Crashes and app-not-responding reports SHALL be returned on their own.

#### Scenario: App crash
- **WHEN** the session's app throws an uncaught exception after an act and the agent calls logs since the last act
- **THEN** the result lists the crash with its stack trace, and lines of other processes are left out

### Requirement: Host logs are masked
Every line `logs` returns SHALL go through the server's redactor, the session's mask and token patterns (Authorization and Bearer values, JWTs, `key=value` pairs whose key names a secret).

#### Scenario: Token in a log line
- **WHEN** the app logs `Authorization: Bearer eyJ...` or the value of an env secret
- **THEN** the returned line shows neither value

#### Scenario: Hostile log line
- **WHEN** a log line is thousands of characters of repeated key-like text
- **THEN** masking it takes linear time and the call returns

#### Scenario: App process started before the window
- **WHEN** the log named a second process of the app before the last act and that process logs after it
- **THEN** logs since the last act keeps that process's lines

#### Scenario: All apps without opt-in
- **WHEN** logs asks for every app's lines and the user's config allows neither leave-app nor other-apps
- **THEN** the call is refused

#### Scenario: No log capture
- **WHEN** the driver cannot capture logs or its capture failed to start
- **THEN** logs says so, and the other host tools still work

### Requirement: Save a host session as a test
The host session SHALL record every act whose device actions all ran, describing each target from the observation it was grounded on. `save_as_test` SHALL turn the recorded actions (all, or those picked) into a YAML test of natural-language steps, `device:` steps for network and biometric actions, and the `assert: visible` / `not_visible` checks given, validated by the test DSL before anything is written. A recorded step holding a placeholder reference SHALL be left out with a warning.

#### Scenario: Reproduction kept as a test
- **WHEN** the agent taps "Sign in", types into the Email field and calls save_as_test with an assert
- **THEN** the written test has steps naming "Sign in" and the Email field, the assert, and it compiles

### Requirement: Saved tests stay in the tests directory
`save_as_test` SHALL write only where tests are listed (inside the tests directory, outside dot directories, node_modules and the config, env, flows and suites, case-insensitively), SHALL NOT write a second file with an existing test's id, and SHALL NOT replace an existing file unless asked, and then only a test. It SHALL write no value the session masked: a masked text stays `***` and is reported as a warning.

#### Scenario: Path outside the tests directory
- **WHEN** save_as_test names `../app/src/x.yaml` or an absolute path
- **THEN** the call is refused and nothing is written

#### Scenario: Overwrite of a non-test file
- **WHEN** save_as_test names an existing YAML file that is not a test, with overwrite
- **THEN** the call is refused and the file is unchanged

#### Scenario: Existing test
- **WHEN** the named file exists and overwrite is not set
- **THEN** the call is refused and the file is unchanged

#### Scenario: Dry run
- **WHEN** save_as_test is called with dryRun
- **THEN** it returns the YAML and the numbered recorded steps and writes nothing

#### Scenario: Refused action
- **WHEN** an act was refused or its device action failed
- **THEN** it is not recorded

### Requirement: Host UI tree
`ui_tree` SHALL return every node of a fresh observation in tree order (index, role, id, text, label, hint, bounds, flags, window package), up to a node limit, masked like observe; it SHALL send no screenshot.

#### Scenario: Secret in the tree
- **WHEN** a node's text is the value of an env secret
- **THEN** the tree shows it masked

### Requirement: Host network capture
`acquire_device` SHALL capture the session's network traffic only when asked (`captureNetwork`), on Android, with mitmdump; the device's proxy SHALL be undone at release. `network` SHALL return the requests since the session began or since the last act (method, URL, status, time, sizes), from a HAR redacted as a run's, with no headers or bodies. When mitmdump stops on its own, the device proxy SHALL be reset at the next observe or act.

#### Scenario: Request after a tap
- **WHEN** a tap makes the app call its API and the agent calls network since the last act
- **THEN** the request is listed with its status, its token query values are masked, and its Authorization value appears nowhere

#### Scenario: mitmdump crash
- **WHEN** mitmdump exits during a session
- **THEN** the next observe or act resets the device proxy, and network says the capture stopped

#### Scenario: Capture not asked for
- **WHEN** the session was acquired without captureNetwork
- **THEN** network says capture is off and how to turn it on

### Requirement: Host app install
`install_app` SHALL install a build of the session's app, only when a workspace env names it and it is no system app, from the session env's `app_file` or from a file inside the workspace root, refusing a file whose app id is not the session's app before anything is installed, and SHALL relaunch the app unless asked not to.

#### Scenario: Another app's build
- **WHEN** install_app names an APK whose package is not the session's app
- **THEN** the call is refused and nothing is installed

#### Scenario: App no env names
- **WHEN** the session is for an app no workspace env names (the other-apps opt-in), or a system app
- **THEN** install_app is refused

#### Scenario: File outside the workspace
- **WHEN** install_app names a file outside the workspace root
- **THEN** the call is refused
