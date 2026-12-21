## MODIFIED Requirements

### Requirement: Host-agent mode
`observe_device` SHALL return the screen's compact element list, with its screenshot when the call asks for it or the image tells more than the list, and `act_on_device` SHALL perform one action, with no model configured. A host session SHALL lease its device from the pool the runs use, `act_on_device` SHALL apply the planner's action policy with opt-ins from the user-level config's `allow:` only, and a session SHALL be released on request, when idle and at shutdown.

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
- **WHEN** the host session holds every device one of a new run's tests could use (of the run's platform, else of the test's one platform, else of the platforms its env names an app for; a shut-down simulator, an unauthorized phone or a quarantined device is none)
- **THEN** the run is refused, naming release_device

#### Scenario: Call cut short
- **WHEN** an act_on_device call was cancelled after its time limit and its device action is still running
- **THEN** the next observe_device or act_on_device waits briefly for it, else is refused, and nothing else reaches the device meanwhile

#### Scenario: Idle session
- **WHEN** 10 minutes pass after a host session's last call ended, with no new call on it (every call that uses the session's device, observe_device, act_on_device, get_app_logs or another, starts the 10 minutes again)
- **THEN** its device is released and later calls on it say the session ended
