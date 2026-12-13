## ADDED Requirements

### Requirement: Report viewer
The report SHALL list the runs in an artifacts dir (its `summary.json` and those of its direct subdirectories), a run's tests with status, duration and message, and a test's steps in order from its `events.jsonl` with status, message, actions and screenshots. Text from these files SHALL be rendered as text, never parsed as HTML.

#### Scenario: Open a failed test
- **WHEN** the user opens a failed test
- **THEN** its first step that did not pass is selected and that step's screenshots, actions and message are shown

#### Scenario: Open a retried test
- **WHEN** the user opens a test that ran more than once
- **THEN** the attempt the summary's result comes from is shown, with a link to each other attempt

#### Scenario: Screen text with markup
- **WHEN** a step message contains `<img src=x onerror=alert(1)>`
- **THEN** the report shows those characters and creates no element from them

### Requirement: Local report server
`serveReport` SHALL bind 127.0.0.1 by default and refuse non-loopback addresses, require the session token, answer only GET and HEAD, and serve only regular files inside the artifacts dir with an allowlisted type (never HTML, SVG or scripts). It SHALL send a Content-Security-Policy that allows only same-origin scripts and no inline script.

#### Scenario: Path traversal
- **WHEN** a request names `../`, `%2e%2e/`, an absolute path or a symlink that leads out of the artifacts dir
- **THEN** the server answers 404 and sends nothing from outside the dir

#### Scenario: Directory
- **WHEN** a request names a directory inside the artifacts dir
- **THEN** the server answers 404 without a listing

#### Scenario: No token
- **WHEN** a request carries neither the token nor the session cookie
- **THEN** the server answers 401

### Requirement: Step and video sync
Selecting a step SHALL seek the video to that step's time and show its screenshot, actions, verdict and cost.

#### Scenario: Click step 4
- **WHEN** the user clicks step 4
- **THEN** the video jumps to step 4

### Requirement: Live progress
While a run is in progress the report SHALL update without reload.

#### Scenario: Running test
- **WHEN** a step finishes
- **THEN** it appears within 2 seconds
