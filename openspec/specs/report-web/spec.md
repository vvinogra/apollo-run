# report-web Specification

## Purpose

The report viewer shows runs, tests, attempts and steps (screenshots, actions, verdict and its source, cost, cache use) from a run's artifacts, follows a run in progress over server-sent events, and plays an attempt's recording in step with its steps. It is served read-only on loopback behind a session token and a strict Content-Security-Policy, keeps no recording that may show a secret or remembered value, and the pages it builds never show a remembered value.

## Requirements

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

### Requirement: Verdict, cost and cache
The report SHALL show what decided each test's status (assertion, verifier, step verdict, budget stop, infrastructure or platform filter) and why; each test's cost over every attempt; the run's cost against its budget; replay-cache counts per test and run; and per step its cost and whether it was replayed, run live or healed. A field an older summary lacks SHALL be shown as unknown or left out, never guessed.

#### Scenario: Assertion failure
- **WHEN** a test failed because an `assert:` failed
- **THEN** the report says an assertion decided it

#### Scenario: Skipped for the platform
- **WHEN** the run skipped a test because its `platforms` exclude the run's platform, or no usable device of its one platform was connected
- **THEN** the run lists it as not executed, decided by the platform filter, with the reason, and the run is not shown as an error for it

#### Scenario: Replayed step
- **WHEN** a step's actions were replayed from the cache
- **THEN** its row shows a replayed badge and its cost

#### Scenario: Older summary
- **WHEN** summary.json has no cost or cache fields
- **THEN** the report shows the rest, cost as NA and no cache counts

### Requirement: Device roles and remembered values
For a multi-device test the report SHALL show the device role each step ran on. A `remember` step SHALL be shown by its kind and memory key, and the report SHALL NOT show a remembered value: the runner's message of a remember step, and the part of a test or attempt message that quotes one, SHALL be replaced by fixed text. A role or key that is not well-formed SHALL be left out.

#### Scenario: Step on another device
- **WHEN** a step of a multi-device test ran on role `bob`
- **THEN** its row names `bob`

#### Scenario: Remembered value
- **WHEN** a `remember` step read `493817` and the runner's messages quote it
- **THEN** the viewer's pages show the step's key and status and show `493817` nowhere in the messages, step texts and timeline they build from `summary.json` and `events.jsonl`
- **AND** the raw files under `/files/` are served as the runner wrote them: the runner masks the value there once the attempt finishes, but an attempt that never finished, or an older runner's files, may still hold it

#### Scenario: Secret inside a memory key
- **WHEN** the runner scrubbed a secret value out of a remember step's key (secret `admin`, key `admin_pin`) and a test message quotes that step
- **THEN** the message keeps its text up to the quoted step and shows a fixed text with no reason after it, never what the step read

### Requirement: Local report server
`serveReport` SHALL bind 127.0.0.1 by default and refuse non-loopback addresses, require the session token, answer only GET and HEAD, and serve only regular files inside the artifacts dir with an allowlisted type (never HTML, SVG or scripts), whole or one byte range of them. It SHALL send a Content-Security-Policy that allows only same-origin scripts and no inline script.

#### Scenario: Path traversal
- **WHEN** a request names `../`, `%2e%2e/`, an absolute path or a symlink that leads out of the artifacts dir
- **THEN** the server answers 404 and sends nothing from outside the dir

#### Scenario: Directory
- **WHEN** a request names a directory inside the artifacts dir
- **THEN** the server answers 404 without a listing

#### Scenario: Seek in a recording
- **WHEN** a GET for a file inside the dir asks for `Range: bytes=1000-1999`
- **THEN** the server answers 206 with exactly those bytes and `Content-Range: bytes 1000-1999/<size>`, and answers 416 for a range that starts past the end

#### Scenario: No token
- **WHEN** a request carries neither the token nor the session cookie
- **THEN** the server answers 401

### Requirement: Step and video sync
Selecting a step SHALL show its screenshot, actions, verdict and cost and, when the attempt was recorded (`--record-video`), seek the video to just after that step's start. The step's screenshot SHALL cover the video until the video has a decoded frame there, and while the video plays the step being played SHALL be marked. A recording that failed or could not start SHALL NOT change the test's result.

#### Scenario: Click step 4
- **WHEN** the user clicks step 4 of a recorded test
- **THEN** the video jumps to just after step 4's start

#### Scenario: Seek without a black frame
- **WHEN** the video has not decoded the frame at step 4's start yet
- **THEN** step 4's screenshot is shown over the video until it has

#### Scenario: Playing
- **WHEN** the video plays past the start of step 5
- **THEN** step 5 is marked as the step being played

#### Scenario: Device that cannot record
- **WHEN** a test runs with `--record-video` on a device that cannot record
- **THEN** the test's result is the one it gets without recording, and the report says why there is no video

#### Scenario: Step times from the video's end
- **WHEN** a recording's first frame came 800 ms after its start answered
- **THEN** the steps are placed from the stop request less the video's duration, which lies between the start request and 2 s after the start answered

#### Scenario: Video cut short
- **WHEN** the stop request less the video's duration falls outside that window
- **THEN** the steps are placed from when the start answered

### Requirement: Recordings keep no secret
A video that may show a secret SHALL NOT be kept under a name the report serves. A test that uses secrets SHALL NOT be recorded, and a recording SHALL be kept only after it stopped cleanly and no event of its attempt held a secret, nor once a screenshot of its attempt was left out for showing a remembered value.

#### Scenario: Test that uses a secret
- **WHEN** a test that types `${secrets.password}` runs with `--record-video`
- **THEN** no recording is made, and the report says the test was not recorded because it uses secrets

#### Scenario: Exit before the video is kept
- **WHEN** a second Ctrl-C exits the process while a recording is being finalised
- **THEN** the file keeps a dot-name the report server does not serve, and the next run in that dir deletes it

#### Scenario: Secret seen while recording
- **WHEN** an event of a recorded attempt holds a secret, and the first Ctrl-C then cancels the run
- **THEN** the recording is deleted when that event is written, and the run stops without leaving it behind

#### Scenario: Remembered value on a recorded screen
- **WHEN** a screenshot of a recorded attempt is left out because its screen showed a remembered value
- **THEN** the attempt's video is not kept, and the test view says the recording was left out because a remembered value was on screen

### Requirement: Live progress
While a run is in progress the report SHALL update without reload. A run with per-test events and no `summary.json` yet SHALL be listed as in progress, or as unfinished once none of its events has changed for 10 minutes. A `summary.json` that says `state: running` (what `apollo-run run` writes while its run goes) is not the run's result: the report SHALL treat such a run as one with no `summary.json` yet.

#### Scenario: Running test
- **WHEN** a step finishes
- **THEN** it appears within 2 seconds

#### Scenario: Run completes
- **WHEN** `summary.json` appears while the run is shown
- **THEN** the page shows the finished run and stops following it

#### Scenario: Killed run
- **WHEN** a run has no `summary.json` and none of its events has changed for 10 minutes
- **THEN** it is listed as unfinished and the page stops following it

#### Scenario: Unfinished run written to again
- **WHEN** a run shown as unfinished in a visible tab is written to again
- **THEN** the page follows it again within a minute

#### Scenario: A summary of a run still going
- **WHEN** a run's `summary.json` says `state: running` and its events are being written
- **THEN** the run is listed as in progress and followed, not shown as a finished run, and the page shows the finished run once the `summary.json` that says `state: done` replaces it

#### Scenario: A killed run that left its summary
- **WHEN** a run's `summary.json` says `state: running` and none of its events has changed for 10 minutes
- **THEN** it is listed as unfinished

### Requirement: Live stream limits
The server SHALL send a run's progress as server-sent events only to requests holding the session, for a valid run of the artifacts dir, with at most 16 streams open at once; it SHALL look at one run's files once at a time and at most 4 runs at once, and SHALL end every stream when it closes. A page SHALL hold its stream only while its tab is visible, and SHALL stop reopening it once the run or the session is gone.

#### Scenario: Stream limit
- **WHEN** 16 event streams are open and another is requested
- **THEN** the server answers 503

#### Scenario: Hidden tab
- **WHEN** the tab showing a run in progress is hidden
- **THEN** its event stream is closed, and opened again with the page reloaded when the tab is shown

### Requirement: Report command
`apollo-run report [dir]` SHALL serve the artifacts dir `dir` (default `./artifacts`, relative to the current directory) with the local report server, print the URL to open with its token, and keep serving until SIGINT or SIGTERM, then close the server and exit 0. `--port <n>` SHALL pick the port, 1 to 65535; without it a free port is used. A missing dir, a bad port, more than one dir, an unknown option or a server that fails to start SHALL exit 2 with a message and serve nothing.

#### Scenario: Open the last run
- **WHEN** the user runs `apollo-run report` in a directory with `./artifacts`
- **THEN** the URL of the viewer for `./artifacts` is printed and the viewer serves until Ctrl-C

#### Scenario: No run yet
- **WHEN** the user runs `apollo-run report` where no `./artifacts` dir exists
- **THEN** it exits 2 and says to run `apollo-run run` first or name the artifacts dir

### Requirement: The run page names the suite and the flows
The report viewer's run page SHALL show the suite's name and description and the flows with a name or a description, when `summary.json` has them.

#### Scenario: A summary with a suite
- **WHEN** the run page shows a `summary.json` with `suite` and `flows`
- **THEN** it shows the suite's name and description and each named or described flow, as text
