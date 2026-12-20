## ADDED Requirements

### Requirement: Host wait for a condition
`wait_for` SHALL take exactly one condition: a log line of the session app holding a text, a captured request whose method or URL holds a text, an element holding a text that appears, or one that is gone. It SHALL wait up to a timeout of at most 60 seconds and return whether it matched, what matched (masked), the time it took and a fresh observation. A log scope or request condition SHALL follow the same opt-ins and capture as `logs` and `network`.

#### Scenario: Toast after a delay
- **WHEN** a tap shows an error text two seconds later and the agent waits for an element holding that text
- **THEN** wait_for returns matched with the element and the time it took

#### Scenario: Condition never holds
- **WHEN** the condition does not hold before the timeout
- **THEN** wait_for returns not matched after the timeout, with a fresh observation, and is no error

#### Scenario: Request without capture
- **WHEN** the agent waits for a request in a session acquired without captureNetwork
- **THEN** the call is refused and says how to turn capture on

### Requirement: Host observation changes
`observe` with `changes` SHALL return the elements added and removed since the session's previous observation instead of the whole list, and the whole list when no previous observation exists or most of the screen changed. Indices SHALL stay valid for act as with a full observation.

#### Scenario: One element appears
- **WHEN** a dialog adds one button to an otherwise unchanged screen and the agent observes with changes
- **THEN** the result lists that button as added and nothing as removed, and act can name its index

#### Scenario: New screen
- **WHEN** most elements differ from the previous observation
- **THEN** the full element list is returned and the result says so

### Requirement: Host bug report
`export_report` SHALL write one Markdown report of the host session under the workspace's reports directory, never outside the workspace and never over an existing file. It SHALL include the device and app build, the recorded steps, crashes (symbolicated when symbols are known), the session app's warning and error log lines, failed requests when capture is on, recordings, a final screenshot, and the session as test YAML. Every value SHALL be masked as the other host tools mask it.

#### Scenario: Report after a crash
- **WHEN** the app crashed during the session and the agent exports a report
- **THEN** the report holds the steps, the crash stack and the test YAML, and no env secret value

#### Scenario: Existing report file
- **WHEN** export_report names a file that exists
- **THEN** the call is refused and the file is unchanged

### Requirement: Host crash symbolication
Crashes returned by `logs` and `export_report` SHALL be mapped back to source when the build's symbols are known: an Android `mapping.txt` retraces names and lines, an iOS dSYM symbolicates the app's frames through `atos` on macOS. Symbols SHALL come from the env's `symbols:`, from next to its `app_file`, or from `install_app`'s `symbols`. Without symbols the trace SHALL be returned as captured, with a note on how to add them.

#### Scenario: Obfuscated Android crash
- **WHEN** a release build crashes with an obfuscated trace and its mapping.txt is known
- **THEN** logs returns the crash with the original class, method and line names

#### Scenario: Symbols from install_app
- **WHEN** install_app installs a build with `symbols` naming its mapping file inside the workspace
- **THEN** later crashes of that build are retraced with it, and a symbols path outside the workspace is refused

#### Scenario: No symbols
- **WHEN** no symbols are known for the build
- **THEN** the crash is returned as captured with a note naming the env `symbols:` key

### Requirement: Host screen recording
`record` SHALL start and stop a screen recording of the session's device, saved under the workspace's recordings directory. One recording SHALL run at a time, a recording SHALL stop at its length cap and at release, and stop SHALL return the file's workspace-relative path.

#### Scenario: Record a reproduction
- **WHEN** the agent starts a recording, acts, and stops it
- **THEN** a video file exists under the recordings directory and its path is returned

#### Scenario: Release while recording
- **WHEN** the session is released with a recording running
- **THEN** the recording is stopped and kept

### Requirement: Host network faults
`network_fault` SHALL, in a session whose network is captured and only with the user's `network-faults` opt-in, set rules that make matching requests (by URL text and optional method) fail: a status code, a delay of at most 60 seconds, a dropped connection, or a replaced response body. The active rules SHALL be listed in every `network` result, replaced or cleared by the next call, and cleared at release. Requests a rule changed SHALL be marked as faulted.

#### Scenario: Checkout returns 500
- **WHEN** a rule makes POST /checkout return 500 and the app submits an order
- **THEN** the app receives 500, and network lists the request as faulted with the active rule

#### Scenario: No opt-in
- **WHEN** the user did not allow network-faults
- **THEN** network_fault is refused and names the opt-in

### Requirement: Host network fault scope
An Android device proxy and a real iPhone's Wi-Fi proxy carry every app's traffic, so `network_fault`'s description SHALL say its rules affect every app on the device, and in such a session a rule whose match does not start with a host SHALL be refused (a file name such as config.json is no host). Only an iOS simulator's local capture, which sees the app's process alone, SHALL accept a match without a host.

#### Scenario: Rule without a host on a device proxy
- **WHEN** an Android or real-iPhone session sets a rule whose match is a path alone, such as /checkout
- **THEN** network_fault is refused, says the rules affect every app on the device and that the match must start with the server's host, and no rule changes

#### Scenario: Path rule on a simulator
- **WHEN** an iOS simulator session sets a rule whose match is a path alone
- **THEN** the rule is accepted

### Requirement: Host network fault matching
A fault rule whose match names a host SHALL match only requests to that host or one of its subdomains, on its scheme and port when given, whose path starts with the match's path; it SHALL never match by the URL's text.

#### Scenario: Host rule does not match another server
- **WHEN** a rule's match is example.com and another app requests cdn.notexample.com or a URL whose query holds example.com
- **THEN** the rule does not apply to those requests

### Requirement: Host iOS network capture
`captureNetwork` on iOS SHALL be refused unless the user allowed `ios-network-capture`. With it, a simulator session SHALL capture the session app's traffic through mitmdump local capture after adding mitmproxy's CA to that simulator's keychain, and a real-device session SHALL start mitmdump on the local network and return the host address, port and the manual steps to set the device's Wi-Fi proxy and trust the certificate. The repository SHALL document both setups.

#### Scenario: iOS without the opt-in
- **WHEN** an iOS session asks for captureNetwork and the user did not allow ios-network-capture
- **THEN** acquire_device is refused, names the opt-in and the setup guide, and the device is given back

#### Scenario: Real iPhone setup
- **WHEN** a real-iPhone session asks for captureNetwork with the opt-in
- **THEN** the result gives the proxy address and port and the steps to set the Wi-Fi proxy and trust the certificate

### Requirement: Host iPhone proxy safety
A real iPhone's proxy SHALL require a per-session password, serve only the first address that authenticates, and refuse to connect to this computer itself: loopback and unspecified addresses, the computer's own addresses, and names that resolve to them.

#### Scenario: Real iPhone reaches for this computer
- **WHEN** a request through a real iPhone's proxy targets a loopback address, a name that resolves to one, or one of the computer's own addresses
- **THEN** the proxy refuses the connection and nothing is sent to that address

### Requirement: Host iPhone Wi-Fi proxy undo
A real iPhone's Wi-Fi proxy is set by the user and the server cannot change it, so it SHALL NOT be undone by the server. The acquire result SHALL give the steps to undo it, release_device SHALL remind the user to undo it, and when mitmdump stops on its own, network SHALL say the capture stopped, that the Wi-Fi proxy still points at this computer, and give the undo steps.

#### Scenario: mitmdump crash on a real iPhone
- **WHEN** mitmdump exits during a real-iPhone session
- **THEN** network says the capture stopped, that the iPhone's Wi-Fi proxy still points at this computer, and gives the steps to undo it

#### Scenario: Release on a real iPhone
- **WHEN** a real-iPhone session with captureNetwork is released
- **THEN** release_device reminds the user to turn the iPhone's Wi-Fi proxy off

### Requirement: Host app state
`app_state` SHALL read, never write, the session app's own data: list its files, read a shared preferences or plist file or a text file, and run a single read-only SQLite query on a copy of a database. On Android it SHALL use `run-as` and refuse a non-debuggable build with a clear reason; on iOS it SHALL read a simulator's app data container. Paths SHALL stay inside the app's data, results SHALL be size-capped and masked.

#### Scenario: Token saved after login
- **WHEN** the agent reads the app's shared preferences after logging in
- **THEN** the keys are listed and the token's value is masked

#### Scenario: Write query
- **WHEN** the query is not a read-only SELECT
- **THEN** the call is refused

#### Scenario: Release build on Android
- **WHEN** the app is not debuggable
- **THEN** app_state is refused and says it needs a debuggable build

### Requirement: Host performance probes
`perf` SHALL return, for the session's app, frame statistics on Android (frames rendered, janky frames and their share, 50th/90th/95th/99th percentile frame times) and memory (total PSS) since the last reset or the app's start, and SHALL reset the frame statistics when asked. On an iOS simulator it SHALL return memory only and say frame statistics are not available.

#### Scenario: Measure a scroll
- **WHEN** the agent resets perf, scrolls a list, and reads perf
- **THEN** the result holds the frames of that scroll, the janky share and memory

## MODIFIED Requirements

### Requirement: Host network capture
`acquire_device` SHALL capture network traffic only when asked (`captureNetwork`): on Android with mitmdump, on iOS only with the `ios-network-capture` opt-in. A device proxy the server set SHALL be undone at release, and at the next observe or act after mitmdump stops; a real iPhone's Wi-Fi proxy is excluded. `network` SHALL return the requests since the session or the last act (method, URL, status, time, sizes), redacted as a run's HAR, with no headers or bodies.

#### Scenario: Request after a tap
- **WHEN** a tap makes the app call its API and the agent calls network since the last act
- **THEN** the request is listed with its status, its token query values are masked, and its Authorization value appears nowhere

#### Scenario: mitmdump crash
- **WHEN** mitmdump exits during an Android session
- **THEN** the next observe or act resets the device proxy, and network says the capture stopped

#### Scenario: Capture not asked for
- **WHEN** the session was acquired without captureNetwork
- **THEN** network says capture is off and how to turn it on
