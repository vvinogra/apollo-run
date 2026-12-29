## MODIFIED Requirements

### Requirement: Host-agent mode
`observe_device` SHALL return the screen's compact element list, with its screenshot when the call asks for it or the image tells more than the list, and `act_on_device` SHALL perform one action or a short list of them, with no model configured. A host session SHALL lease its device from the pool the runs use, `act_on_device` SHALL apply the planner's action policy with opt-ins from the user-level config's `allow:` only, and a session SHALL be released on request, when idle and at shutdown.

#### Scenario: No API key
- **WHEN** no provider key is set
- **THEN** observe_device and act_on_device still work

#### Scenario: Stale index
- **WHEN** act_on_device names an element index and the screen no longer shows that element as the last observation did
- **THEN** the call is a tool error and nothing is performed

#### Scenario: Outside the app
- **WHEN** act_on_device launches an app other than the session's, or asks for clearState without the user's opt-in
- **THEN** the call is refused and nothing reaches the device

#### Scenario: Device used by a run
- **WHEN** a run of the server holds the only usable matching device (a shut-down simulator, or a device the server's pool quarantined after a failed reset, is none) and the agent calls acquire_device
- **THEN** the call is refused, saying a run uses the device

#### Scenario: Quarantined device
- **WHEN** two matching devices are ready, the server's pool quarantined one after its reset failed, and the agent calls acquire_device
- **THEN** the session leases the other device

#### Scenario: Run behind the host session
- **WHEN** the host session holds every device one of a new run's tests could use (of the run's platform, else of the test's one platform, else of the platforms its env names an app for; a shut-down simulator, an unauthorized phone or a quarantined device is none, nor one of a remote adb server while another matches)
- **THEN** the run is refused, naming release_device

#### Scenario: Call cut short
- **WHEN** an act_on_device call was cancelled after its time limit and its device action is still running
- **THEN** the next observe_device or act_on_device waits briefly for it, else is refused, and nothing else reaches the device meanwhile

#### Scenario: Idle session
- **WHEN** 10 minutes pass after a host session's last call ended, with no new call on it (every call that uses the session's device, observe_device, act_on_device, get_app_logs or another, starts the 10 minutes again)
- **THEN** its device is released and later calls on it say the session ended

### Requirement: Devices of an adb server on another computer
`list_devices` SHALL NOT call a device ready when its adb server counts as on another computer or is found tunneled: one a run would lease or wait for is `needs_action`, with why, unless a host session drives it. `acquire_device` SHALL take a device of a server that counts as remote only when it is named or no other can be leased, now or once free or booted, as a run's pool does.

#### Scenario: Listed
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and `list_devices` is called
- **THEN** its Android devices are `needs_action`, with a reason naming the computer

#### Scenario: The only device
- **WHEN** such a device is the only one and `acquire_device` is called
- **THEN** its driver is started

#### Scenario: Listed behind a tunnel
- **WHEN** the adb server is tunneled and `list_devices` is called
- **THEN** its Android devices are `needs_action`, with a reason naming a tunnel

#### Scenario: A nearer device still booting
- **WHEN** a remote server's device is ready and a local one is booting, and `acquire_device` is called
- **THEN** the local one is leased once booted

#### Scenario: A nearer device used by a run
- **WHEN** a run holds the only local device and a remote server has a free one
- **THEN** `acquire_device` is refused, saying a run uses the device

### Requirement: Truthful tool annotations
Every tool's hints SHALL match what it does in its widest use. `readOnlyHint` SHALL be true only when a call changes nothing on a device, in the workspace or on this machine, its bookkeeping and an adb probe forward it removes aside; `destructiveHint` when it may replace or remove something it does not put back; `openWorldHint` when it calls a model provider or makes the app under test run. `idempotentHint` SHALL be false for a read-only tool whose repeated call reads a different window.

#### Scenario: Requests listed again and again
- **WHEN** the agent calls get_network_requests several times in a captured session
- **THEN** mitmdump is not restarted and the device proxy is not set again, and get_network_requests is annotated read-only

#### Scenario: Acquire a device
- **WHEN** a host lists the tools
- **THEN** acquire_device is annotated destructive: it clears the Android log buffer and, with captureNetwork, replaces the device's HTTP proxy

#### Scenario: Install and launch
- **WHEN** a host lists the tools
- **THEN** install_app is annotated destructive and open-world, as act_on_device is: it replaces the installed build and launches the app, which may reach the network

#### Scenario: Fault rules
- **WHEN** a host lists the tools
- **THEN** set_network_faults is annotated destructive: a call replaces the active rules, and the rules make requests of every app on the device fail

#### Scenario: Reads that move a mark
- **WHEN** a host lists the tools
- **THEN** get_app_logs and get_network_requests (`last_read`), observe_device (`changes`) and wait_for_condition are annotated read-only and not idempotent
