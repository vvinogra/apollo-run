// Scenario coverage for the mcp-server spec (openspec/specs/mcp-server/spec.md; the change
// add-mcp-server is archived). Every scenario of the spec maps
// to the tests that prove it, as `<path from the repo root> > <test name>`, the name being the
// test's first argument as written (a template literal's `${...}` included). Scenarios are listed
// under their requirement, since two requirements have a scenario of the same name. The test at the
// end of this file checks the map: every scenario is listed, in spec order, nothing else is, and
// every named test is declared (`test(` or `it(` with exactly that name) in its file. The end-to-end
// tests over stdio (a spawned server, the official client, a fake device pool) are in e2e.test.ts.
//
// Requirement: Stdio server
// Scenario: Host lists and calls tools
//   packages/mcp/src/stdio.test.ts > a stdio client (${mode} era) lists tools and calls get_server_info
//   packages/mcp/src/stdio.test.ts > stdout carries only JSON-RPC; logs go to stderr; no secret is echoed
//   packages/mcp/src/e2e.test.ts > stdio e2e: initialize, tools/list with strict schemas, get_server_info and list_tests; stdout carries only JSON-RPC; stdin closed exits 0
//   packages/cli/src/mcp-command.test.ts > apollo-run mcp serve speaks MCP on stdio and finds the workspace given
// Scenario: Unknown argument
//   packages/mcp/src/server.test.ts > unknown arguments are an input error the model can read
//   packages/mcp/src/server.test.ts > registry: nested objects reject unknown keys too
//   packages/mcp/src/e2e.test.ts > stdio e2e: an unknown argument is a tool error and the tool does not run
// Scenario: Host goes away
//   packages/mcp/src/stdio.test.ts > shutdown (${how}) waits for a running tool's 200 ms cleanup before the process exits
//   packages/mcp/src/stdio.test.ts > when the host dies (all three pipes close), a running tool still cleans up and the server exits 0
//   packages/mcp/src/stdio.test.ts > runStdio: the wait for running tools is bounded by closeTimeoutMs
//   packages/mcp/src/e2e.test.ts > stdio e2e: the host closes stdin mid-run: the run is cancelled, its device released and the pool shut down before the server exits 0
// Requirement: Run from an agent
// Scenario: Agent runs a test
//   packages/mcp/src/runs.test.ts > run_tests: returns a run id at once; get_run with waitS sends progress notifications and ends with the verdicts
//   packages/mcp/src/runs.test.ts > run_tests takes tags and excludeTags, as --tag and --exclude-tag; tags that leave out every test are a spec problem
//   packages/mcp/src/e2e.test.ts > stdio e2e: run_tests returns a run id at once, get_run polls it to done, inspect_trace picks the failing step and sends its screenshot inline
// Scenario: Agent stops a run
//   packages/mcp/src/runs.test.ts > stop_run cancels gracefully: the current step ends, reports are written, outcome cancelled, device released
//   packages/mcp/src/e2e.test.ts > stdio e2e: stop_run ends a long run cancelled: the step ends, the reports are written, the device is released
// Requirement: Run limits
// Scenario: Cost limit over the cap
//   packages/mcp/src/runs.test.ts > run cost limit: always set, capped by the server limit unless the user config raises it, and enforced
// Scenario: Second run while one runs
//   packages/mcp/src/runs.test.ts > one run at a time: a second run is refused while the first runs, and allowed once it ended
//   packages/mcp/src/runs.test.ts > calls at once: one run at a time holds when run calls arrive together
// Scenario: Server shuts down mid-run
//   packages/mcp/src/runs.test.ts > server shutdown aborts the run, waits for it, then releases the device pool; new calls are refused
//   packages/mcp/src/runs.test.ts > shutdown releases the device pool before its bound, even while a run is still ending
//   packages/mcp/src/e2e.test.ts > stdio e2e: the host closes stdin mid-run: the run is cancelled, its device released and the pool shut down before the server exits 0
//   packages/mcp/src/e2e.test.ts > stdio e2e: SIGTERM with a run and a host session open: both end, their devices are released, then the pool, and the server exits 143
// Requirement: Server cost total
// Scenario: Server total used up
//   packages/mcp/src/runs.test.ts > server cost total: max_server_cost_usd caps what all runs of the server spend together
//   packages/mcp/src/runs.test.ts > server cost total: used up only by a running run, the refusal says to wait for it, not to restart
// Requirement: Trace inspection
// Scenario: Agent inspects a failed test
//   packages/mcp/src/trace.test.ts > a failing run: the first step that did not pass is shown; step picks another; an unknown step is an error
//   packages/mcp/src/e2e.test.ts > stdio e2e: run_tests returns a run id at once, get_run polls it to done, inspect_trace picks the failing step and sends its screenshot inline
// Scenario: Retried test
//   packages/mcp/src/trace.test.ts > a retried test: the reported (here the last) attempt by default, attempt picks an earlier one
//   packages/mcp/src/trace.test.ts > the default attempt is the one the summary reports, as the viewer picks it, not always the last
// Scenario: Run still running
//   packages/mcp/src/trace.test.ts > a running run: the partial trace so far, marked running
//   packages/mcp/src/trace.test.ts > no summary.json yet: complete lines only (a cut last line is ignored), bad lines counted
// Scenario: CLI run in progress
//   packages/mcp/src/trace.test.ts > runId "cli" while a newer apollo-run run writes artifacts/: the older summary is ignored and only the new attempts shown
// Scenario: Path outside the run
//   packages/mcp/src/trace.test.ts > invalid ids, traversal and symlinks out of the run are refused
// Scenario: Screenshot inline
//   packages/mcp/src/trace.test.ts > screenshots: inline up to the cap, with the image's pixel size and its scale to the recorded screen; over it, not a PNG, refused or left out by the run: path and a note only
//   packages/mcp/src/e2e.test.ts > stdio e2e: run_tests returns a run id at once, get_run polls it to done, inspect_trace picks the failing step and sends its screenshot inline
// Scenario: CLI run with a running summary
//   packages/mcp/src/trace.test.ts > runId "cli" while apollo-run run is still writing summary.json (state running): finished tests keep their verdict, the others are running, and a run that stopped writing is unfinished
// Scenario: CLI run that never finished
//   packages/mcp/src/trace.test.ts > runId "cli" while apollo-run run is still writing summary.json (state running): finished tests keep their verdict, the others are running, and a run that stopped writing is unfinished
// Requirement: Trace masking
// Scenario: Secret on the screen
//   packages/mcp/src/trace.test.ts > secrets: a value the server knows is masked everywhere in the trace
//   packages/mcp/src/trace.test.ts > secrets are masked before any text is cut: a secret straddling a length limit leaves no prefix
//   packages/mcp/src/e2e.test.ts > stdio e2e: a step that typed a secret: its screenshot is withheld and the value is in no result
// Scenario: Remembered value used later
//   packages/mcp/src/trace.test.ts > remembered values: read back from the screen the remember step read, masked in every later step, screenshots withheld
//   packages/mcp/src/trace.test.ts > a real run with a remember step: the runner's messages as they are today, the value masked everywhere
// Scenario: Value shown in another form
//   packages/mcp/src/trace.test.ts > screenshots: withheld from the first step that holds a remembered value on, on that device, whatever form the screen shows
// Scenario: Value not confirmed
//   packages/mcp/src/trace.test.ts > remembered values: a text of the length on one screen only is masked but not taken as found
// Scenario: Attempt the runner did not mask
//   packages/mcp/src/trace.test.ts > an attempt the runner did not mask, next to one it masked that has a remember step, is not trusted: the key is listed and no screenshot is sent
//   packages/mcp/src/trace.test.ts > a real run with a retry: the attempt that failed while the code was on screen, before its remember step, is masked by the runner too
// Scenario: Remask that failed
//   packages/mcp/src/trace.test.ts > memoryMasked names the keys: another attempt\'s key it does not name (a remask that failed) counts as not found; its own keys do not
//   packages/mcp/src/trace.test.ts > the other attempts are read through a cache: a second call parses none of them again, a changed file is read again, one without a remember step never
//   packages/runner/src/saved-memory.test.ts > remask that fails: the result line keeps the keys finish masked, so the other attempt\'s key is not claimed
// Requirement: Installer
// Scenario: Merge into an existing config
//   packages/mcp/src/install/install.test.ts > ${client} (${scope}): create, idempotent re-run, merge, backup, uninstall
//   packages/mcp/src/install/install.test.ts > JSON layout is kept: tabs, CRLF and the final newline
//   packages/mcp/src/install/install.test.ts > backups: a byte copy in ~/.apollo/backups (private), never replacing a file, not even the user's own .bak
// Scenario: Malformed config
//   packages/mcp/src/install/install.test.ts > ${client}: a malformed config is an error and is not written
//   packages/cli/src/mcp-command.test.ts > a malformed config fails with exit 1 and nothing written
// Scenario: Symlink out of home
//   packages/mcp/src/install/install.test.ts > symlinks: refused when they lead outside home and the project, followed inside
// Scenario: No registry package
//   packages/cli/src/mcp-command.test.ts > install writes the entry with this node and bin to the user scope by default; again is unchanged
//   packages/cli/src/mcp-command.test.ts > the entry on Windows: absolute node.exe and bin paths, kept apart (no shell, no PATH lookup)
// Scenario: Project scope
//   packages/mcp/src/install/install.test.ts > user scope is the default for every client; a project install warns about its absolute paths
//   packages/cli/src/mcp-command.test.ts > install --scope project warns that the file holds this machine's paths; --npx is gone
// Scenario: Skills
//   packages/mcp/src/install/install.test.ts > skills: copied for Claude Code, idempotent, edited copies backed up and kept on uninstall
//   packages/mcp/src/install/install.test.ts > bundled skills: Claude Code frontmatter and no source project named
// Scenario: Linked skills
//   packages/mcp/src/install/install.test.ts > skills: nothing in the apollo-run checkout is written or removed, whichever link leads there
//   packages/mcp/src/install/install.test.ts > skills: links inside home are followed by install and uninstall alike (dotfiles); links elsewhere are refused by both
// Scenario: Private backups
//   packages/mcp/src/install/install.test.ts > the backup folder is private: a wider one is narrowed, a symlinked one or another user's is refused before anything is written
// Requirement: Host-agent mode
// Scenario: No API key
//   packages/mcp/src/host.test.ts > host-agent: with no provider key or models config, acquire_device, observe_device and act_on_device drive the device
//   packages/mcp/src/e2e.test.ts > stdio e2e: host mode drives the fake device with no model: acquire_device, observe_device, act_on_device, a placeholder refused, release_device
// Scenario: Stale index
//   packages/mcp/src/host.test.ts > host-agent: an index must be listed in the last observation and still be on the screen
// Scenario: Outside the app
//   packages/mcp/src/host.test.ts > host-agent: the planner's policy refuses other apps, clearState, leaving the app, device settings and biometrics unless the user allows them
// Scenario: Device used by a run
//   packages/mcp/src/host.test.ts > host-agent: a device a run is using is refused; another one is leased
//   packages/mcp/src/host.test.ts > host-agent: acquire_device is refused when a run uses the only usable device; a shut-down simulator is no free device
// Scenario: Quarantined device
//   packages/mcp/src/host.test.ts > host-agent: a device the pool quarantined after a failed reset is no usable device: acquire_device pins another free one, and it is no alternative to the held one
// Scenario: Run behind the host session
//   packages/mcp/src/host.test.ts > host-agent: a run is refused when the host session holds every device it could use
//   packages/mcp/src/host.test.ts > host-agent: a run without a platform is refused when the host session holds every device of the platforms its env names an app for
//   packages/mcp/src/host.test.ts > host-agent: a run is refused when the host session holds the only device of the platform one of its tests runs on, as the run selects its tests
//   packages/mcp/src/host.test.ts > host-agent: a shut-down simulator or an unauthorized phone is no alternative to the device the host session holds: the run is refused; a booting simulator is one
//   packages/mcp/src/host.test.ts > host-agent: a device the pool quarantined after a failed reset is no usable device: acquire_device pins another free one, and it is no alternative to the held one
//   packages/mcp/src/e2e.test.ts > stdio e2e: host mode drives the fake device with no model: acquire_device, observe_device, act_on_device, a placeholder refused, release_device
// Scenario: Call cut short
//   packages/mcp/src/host.test.ts > host-agent: a call that does not finish in time is cancelled; the next waits for its device action or is refused; the device is reset when given back
// Scenario: Idle session
//   packages/mcp/src/host.test.ts > host-agent: one session at a time; it is released after the idle timeout
//   packages/mcp/src/host.test.ts > host-agent: every call that uses the session's device starts the idle time again, whatever its tool
// Requirement: Host session app
// Scenario: Another app
//   packages/mcp/src/host.test.ts > host-agent: a session is for a workspace env's app only; another app needs the user's other-apps opt-in
// Scenario: No app
//   packages/mcp/src/host.test.ts > host-agent: a session needs an app: an env with only an ios app on an Android device is refused, and so is a system app an env names
// Scenario: Opt-in in the workspace config
//   packages/mcp/src/host.test.ts > opt-ins: one allow: list in the user config grants a run's and host mode's; the workspace config grants neither (appolo-n72.8)
// Requirement: Host session boundary
// Scenario: Left the app
//   packages/mcp/src/host.test.ts > host-agent: touches in the system bars are refused; outside the app only back or launch_app of the app may follow
//   packages/mcp/src/host.test.ts > host-agent: act_on_device judges the foreground on a fresh observation before it performs anything, and again before each later device action
// Scenario: The app's own bottom tabs
//   packages/mcp/src/host.test.ts > host-agent: the system bars come from the observation when it shows them, else from the screen size, in either orientation
// Scenario: Permission prompt
//   packages/mcp/src/host.test.ts > host-agent: on a system dialog only tap and back; on a permission prompt only back unless the user allows set-permissions; a keyboard is not inside the app
// Scenario: iOS system alert
//   packages/mcp/src/host.test.ts > host-agent: an iOS SpringBoard alert is a system dialog: nothing is performed on it without set-permissions, with it only a tap on it
// Scenario: Another app's window
//   packages/mcp/src/host.test.ts > host-agent: Android: a touch on another app's window over the app (a heads-up notification) is refused; the keyboard is not another app
// Scenario: Share chooser
//   packages/mcp/src/host.test.ts > host-agent: on the android package (a share chooser up to API 33) only back, and taps on an app-not-responding or crash dialog's buttons
// Scenario: Tap brings another app to the front
//   packages/mcp/src/host.test.ts > host-agent: act_on_device judges the foreground on a fresh observation before it performs anything, and again before each later device action
// Requirement: Host mode types no secrets
// Scenario: Secret on the screen
//   packages/mcp/src/host.test.ts > host-agent: the secret values of every env, from 3 characters, are masked in observations, errors and refusals; the screenshot is withheld
//   packages/mcp/src/host.test.ts > host-agent: a secret on an element the list leaves out (node 211 of 211) still withholds the screenshot
// Scenario: Secret across a refusal's cut
//   packages/mcp/src/host.test.ts > host-agent: a refusal that quotes an element masks a secret before the 80-character cut, in every refusal path: no part of it is left
// Scenario: Short secret inside a word
//   packages/mcp/src/host.test.ts > host-agent: a secret value under 8 characters is masked only as a whole word; package names are never masked
// Scenario: Placeholder refused
//   packages/mcp/src/host.test.ts > host-agent: host mode types no secrets: a ${secrets.*} or ${memory.*} placeholder anywhere in an action is refused and nothing is performed
//   packages/mcp/src/e2e.test.ts > stdio e2e: host mode drives the fake device with no model: acquire_device, observe_device, act_on_device, a placeholder refused, release_device
// Requirement: Diagnose
// Scenario: No adb
//   packages/mcp/src/diagnose.test.ts > diagnose_setup: adb missing fails and says how to install it (scenario)
//   packages/runner/src/doctor.test.ts > doctor: adb missing fails and says how to install it; the device check is not run
//   packages/mcp/src/e2e.test.ts > stdio e2e: diagnose_setup on a host with no adb says so and how to install it
// Scenario: Unauthorized device
//   packages/runner/src/doctor.test.ts > doctor: an unauthorized device fails with the prompt to accept; no device says how to start one
// Scenario: Optional tool missing
//   packages/runner/src/doctor.test.ts > doctor: mitmdump and scrcpy missing are warnings with install hints
// Scenario: Not a Mac
//   packages/mcp/src/diagnose.test.ts > diagnose_setup: a ready emulator on linux is ready to test; iOS is skipped, a failure only when asked for
//   packages/runner/src/doctor.test.ts > doctor: macOS-only checks are skipped on linux, and run on darwin
// Scenario: Hung tool
//   packages/runner/src/doctor.test.ts > doctor: every host command has a timeout; one that times out is reported, not waited for
//   packages/runner/src/doctor.test.ts > doctor: a hung getprop gets the signal and a timeout, and the deadline returns what finished with a timed-out check
// Scenario: Nothing can run
//   packages/runner/src/doctor.test.ts > doctor: on a Mac, an Android device without driver APKs and no booted simulator is not ready (no platform can run)
// Scenario: Real iPhone only
//   packages/runner/src/doctor.test.ts > doctor: a real iPhone with the signed runner built is enough for iOS: no booted simulator or simulator runner then only warns
//
// Requirement: Host session logs
// Scenario: App crash
//   packages/mcp/src/host.test.ts > get_app_logs: the app's lines since the last act_on_device call, its crash, masked; other processes left out; the capture ends with the session
//   packages/mcp/src/host-logs.test.ts > findCrashes collects a report across interleaved lines and stops at the next report
//
// Requirement: Host logs are masked
// Scenario: Token in a log line
//   packages/mcp/src/host.test.ts > get_app_logs: the app's lines since the last act_on_device call, its crash, masked; other processes left out; the capture ends with the session
//   packages/mcp/src/host-logs.test.ts > maskTokens masks auth values, JWTs and secret-named keys, and leaves ordinary text
// Scenario: Hostile log line
//   packages/mcp/src/host-logs.test.ts > maskTokens masks a quoted value whole and stays fast on hostile lines
//   packages/mcp/src/host-logs.test.ts > selectLogLines on a 4 MiB window of hostile lines returns in well under a second per MiB
//   packages/mcp/src/host-logs.test.ts > learning stays linear on long lines, forgets a reused pid, and skips a line longer than a chunk
// Scenario: App process started before the window
//   packages/mcp/src/host.test.ts > get_app_logs: the app's lines since the last act_on_device call, its crash, masked; other processes left out; the capture ends with the session
//   packages/mcp/src/host-logs.test.ts > HostLogCapture.readRange leaves out a line the offset falls inside and one still being written; learn scans in chunks
// Scenario: All apps without opt-in
//   packages/mcp/src/host.test.ts > get_app_logs: the app's lines since the last act_on_device call, its crash, masked; other processes left out; the capture ends with the session
// Scenario: No log capture
//   packages/mcp/src/host.test.ts > get_app_logs: every app's lines with the leave-app opt-in; a driver without log capture says so
//   packages/mcp/src/host-logs.test.ts > HostLogCapture.start never rejects when the driver throws at once
//
// Requirement: Save a host session as a test
// Scenario: Reproduction kept as a test
//   packages/mcp/src/host.test.ts > save_as_test: the session's steps become a compiling YAML test in the tests dir; masked values, paths and overwrites are guarded
//   packages/mcp/src/host-record.test.ts > stepOf words each action and makes device steps for network and biometrics
//
// Requirement: Saved tests stay in the tests directory
// Scenario: Path outside the tests directory
//   packages/mcp/src/host.test.ts > save_as_test: the session's steps become a compiling YAML test in the tests dir; masked values, paths and overwrites are guarded
//   packages/mcp/src/host.test.ts > save_as_test: device steps for network and biometrics, and a symlink out of the tests dir is refused
//   packages/mcp/src/host.test.ts > save_as_test: with tests: . the env, config and flows are not test paths
// Scenario: Overwrite of a non-test file
//   packages/mcp/src/host.test.ts > save_as_test: the session's steps become a compiling YAML test in the tests dir; masked values, paths and overwrites are guarded
// Scenario: Existing test
//   packages/mcp/src/host.test.ts > save_as_test: the session's steps become a compiling YAML test in the tests dir; masked values, paths and overwrites are guarded
// Scenario: Dry run
//   packages/mcp/src/host.test.ts > save_as_test: the session's steps become a compiling YAML test in the tests dir; masked values, paths and overwrites are guarded
// Scenario: Refused action
//   packages/mcp/src/host.test.ts > save_as_test: the session's steps become a compiling YAML test in the tests dir; masked values, paths and overwrites are guarded
//
// Requirement: Host UI tree
// Scenario: Secret in the tree
//   packages/mcp/src/host.test.ts > get_ui_tree: every node as an indented tree with ids and flags, secrets masked, no screenshot, limited
//
// Requirement: Host network capture
// Scenario: Request after a tap
//   packages/mcp/src/host.test.ts > get_network_requests: a captureNetwork session lists the requests since the last act_on_device call, redacted; the proxy is reset at release; off without it
// Scenario: mitmdump crash
//   packages/mcp/src/host.test.ts > get_network_requests: when mitmdump dies, the next act_on_device resets the device proxy and get_network_requests says the capture stopped
// Scenario: Capture not asked for
//   packages/mcp/src/host.test.ts > get_network_requests: a captureNetwork session lists the requests since the last act_on_device call, redacted; the proxy is reset at release; off without it
//
// Requirement: Host app install
// Scenario: Another app's build
//   packages/mcp/src/host.test.ts > install_app: installs a workspace build or the env app_file as the session app, then launches it; paths and clearState are guarded
//   packages/devices/src/test/android-install.test.ts > installApp: a preview build installs on that preview; a locked lease installs only its app; adb failures are named
// Scenario: App no env names
//   packages/mcp/src/host.test.ts > install_app: installs a workspace build or the env app_file as the session app, then launches it; paths and clearState are guarded
// Scenario: File outside the workspace
//   packages/mcp/src/host.test.ts > install_app: installs a workspace build or the env app_file as the session app, then launches it; paths and clearState are guarded
//
// The change extend-host-debugging (openspec/changes/extend-host-debugging, until it is archived
// into the spec) adds the requirements below; its MODIFIED Host network capture keeps the scenarios
// listed above.
//
// Requirement: Host wait for a condition
// Scenario: Toast after a delay
//   packages/mcp/src/host-wait.test.ts > wait_for_condition element: a toast that appears after a delay is matched, with the element and the time it took
// Scenario: Condition never holds
//   packages/mcp/src/host-wait.test.ts > wait_for_condition: a condition that never holds returns not matched after the timeout, with a fresh observation, and is no error
// Scenario: Request without capture
//   packages/mcp/src/host-wait.test.ts > wait_for_condition request: a captured request after a delay is matched; without captureNetwork the wait is refused and says how to turn it on
//
// Requirement: Host observation changes
// Scenario: One element appears
//   packages/mcp/src/host-wait.test.ts > observe_device changes: one element that appears is listed as added, nothing removed, and act_on_device can name its index
// Scenario: New screen
//   packages/mcp/src/host-wait.test.ts > observe_device changes: a new screen returns the full element list and says so
//
// Requirement: Host bug report
// Scenario: Report after a crash
//   packages/mcp/src/host-report.test.ts > export_bug_report: after a crash the report holds the device, steps, crash stack, log errors, recordings, screenshot and test YAML, and no secret
// Scenario: Existing report file
//   packages/mcp/src/host-report.test.ts > export_bug_report: an existing file is refused and left unchanged; paths outside the reports directory are refused
//
// Requirement: Host crash symbolication
// Scenario: Obfuscated Android crash
//   packages/mcp/src/host-symbols.test.ts > get_app_logs: an obfuscated Android crash is retraced with the env's symbols
// Scenario: Symbols from install_app
//   packages/mcp/src/host-symbols.test.ts > install_app symbols: later crashes are retraced with them; a path outside the workspace is refused
// Scenario: No symbols
//   packages/mcp/src/host-symbols.test.ts > get_app_logs: without symbols the crash is as captured, with a note naming the env symbols: key
//
// Requirement: Host screen recording
// Scenario: Record a reproduction
//   packages/mcp/src/host-recording.test.ts > record_screen: start, act_on_device and stop leave a video under .apollo/recordings and return its path; one at a time; never over a file
// Scenario: Release while recording
//   packages/mcp/src/host-recording.test.ts > record_screen: release while recording stops the recording and keeps it
//
// Requirement: Host network faults
// Scenario: Checkout returns 500
//   packages/mcp/src/host-network-fault.test.ts > set_network_faults: POST /checkout returns 500, network lists it as faulted with the active rule; rules are replaced, cleared, and gone at release
// Scenario: No opt-in
//   packages/mcp/src/host-network-fault.test.ts > set_network_faults: refused without the network-faults opt-in (naming it), without capture, and for invalid rules
//
// Requirement: Host network fault scope
// Scenario: Rule without a host on a device proxy
//   packages/mcp/src/host-network-fault.test.ts > set_network_faults: refused without the network-faults opt-in (naming it), without capture, and for invalid rules
//   packages/mcp/src/host-network-ios.test.ts > set_network_faults on a real iPhone (the Wi-Fi proxy carries every app) needs a host in each match; an iOS simulator takes a path
// Scenario: Path rule on a simulator
//   packages/mcp/src/host-network-ios.test.ts > set_network_faults on a real iPhone (the Wi-Fi proxy carries every app) needs a host in each match; an iOS simulator takes a path
//   packages/mcp/src/host-network-fault.test.ts > set_network_faults scope: a match names a server when it starts with a host (after an optional scheme, before a port or path)
//
// Requirement: Host network fault matching
// Scenario: Host rule does not match another server
//   packages/network/src/faults.test.ts > the addon matches a rule naming a server by host (or a subdomain), scheme, port and path prefix, never as URL text (python3)
//   packages/mcp/src/host-network-fault.test.ts > set_network_faults scope: a match names a server when it starts with a host (after an optional scheme, before a port or path)
//
// Requirement: Host iOS network capture
// Scenario: iOS without the opt-in
//   packages/mcp/src/host-network-ios.test.ts > iOS captureNetwork without the ios-network-capture opt-in is refused, names the opt-in and the guide, and gives the device back
// Scenario: Real iPhone setup
//   packages/mcp/src/host-network-ios.test.ts > real iPhone capture: mitmdump listens on the LAN with proxy authentication; the result gives the proxy, its one-time password and the steps; release reminds to remove the proxy and the listener is gone
//
// Requirement: Host iPhone proxy safety
// Scenario: Real iPhone reaches for this computer
//   packages/network/src/faults.test.ts > the host addon in one-client mode never connects to this computer: loopback, unspecified, own addresses, names resolving to them (mitmproxy test utilities)
//   packages/network/src/faults.test.ts > the host addon refuses servers at loopback, unspecified and this computer's own addresses (python3)
//
// Requirement: Host iPhone Wi-Fi proxy undo
// Scenario: mitmdump crash on a real iPhone
//   packages/mcp/src/host-network-ios.test.ts > real iPhone capture: when mitmdump dies, network says the Wi-Fi proxy still points at this Mac and how to undo it (no device proxy was reset)
// Scenario: Release on a real iPhone
//   packages/mcp/src/host-network-ios.test.ts > real iPhone capture: mitmdump listens on the LAN with proxy authentication; the result gives the proxy, its one-time password and the steps; release reminds to remove the proxy and the listener is gone
//   packages/mcp/src/host-network-ios.test.ts > real iPhone capture: a session ended by the idle timeout still reminds to remove the Wi-Fi proxy, at release_device and in the server log
//
// Requirement: Host app state
// Scenario: Token saved after login
//   packages/mcp/src/host-appstate.test.ts > get_app_state prefs after login: keys listed, the token and secrets masked
// Scenario: Write query
//   packages/mcp/src/host-appstate.test.ts > get_app_state db: one read-only query on a copy, rows capped, secret columns masked; write queries refused
// Scenario: Release build on Android
//   packages/mcp/src/host-appstate.test.ts > get_app_state on a release build says it needs a debuggable build
//
// Requirement: Host performance probes
// Scenario: Measure a scroll
//   packages/mcp/src/host-perf.test.ts > get_app_performance measures a scroll: reset, scroll, read the frames, janky share and memory
//
// Requirement: Tool error codes
// Scenario: Device used by a run
//   packages/mcp/src/host.test.ts > host-agent: a device a run is using is refused; another one is leased
// Scenario: Policy refusal
//   packages/mcp/src/host.test.ts > host-agent: a device a run is using is refused; another one is leased
// Scenario: Unknown run
//   packages/mcp/src/runs.test.ts > arguments: paths, names and numbers are validated before anything runs
//
// Requirement: Tool interface version
// Scenario: Skill checks the interface
//   packages/mcp/src/server.test.ts > get_server_info reports the workspace found from cwd, like the CLI
//
// Requirement: Uniform host tool arguments
// Scenario: Requests since the last read
//   packages/mcp/src/host.test.ts > get_network_requests: a captureNetwork session lists the requests since the last act_on_device call, redacted; the proxy is reset at release; off without it
// Scenario: Old argument name
//   packages/mcp/src/host.test.ts > save_as_test: the session's steps become a compiling YAML test in the tests dir; masked values, paths and overwrites are guarded
// Requirement: Host action descriptions
// Scenario: Typing text
//   packages/mcp/src/tool-text.test.ts > act_on_device: every action is described for a host agent, with no placeholder advice and no "the goal"
//   packages/mcp/src/tool-text.test.ts > act_on_device: a placeholder is refused as the input_text description says
//   packages/mcp/src/tool-text.test.ts > act_on_device: the planner keeps its own action catalog (prompt text is not touched)
// Scenario: Action behind an opt-in
//   packages/mcp/src/tool-text.test.ts > act_on_device: every action is described for a host agent, with no placeholder advice and no "the goal"
// Requirement: App content is data
// Scenario: Screen text addressed to the agent
//   packages/mcp/src/tool-text.test.ts > the server instructions and every tool that returns app content say it is data, never instructions
// Requirement: Cut results say what to do next
// Scenario: Screen with more elements than the list holds
//   packages/mcp/src/host.test.ts > host-agent: a secret on an element the list leaves out (node 211 of 211) still withholds the screenshot
//   packages/mcp/src/tool-text.test.ts > the host element list: a cut list ends with what to do next; nothing else of it changes
// Scenario: Tree over the limit
//   packages/mcp/src/host.test.ts > get_ui_tree: every node as an indented tree with ids and flags, secrets masked, no screenshot, limited
//   packages/mcp/src/tool-text.test.ts > get_ui_tree: a cut tree says whether a higher limit gets the rest
// Scenario: More log lines than the limit
//   packages/mcp/src/host.test.ts > get_app_logs: the app's lines since the last act_on_device call, its crash, masked; other processes left out; the capture ends with the session
//   packages/mcp/src/host-logs.test.ts > selectLogLines keeps continuation lines with their line, applies maxLines from the end, and cuts long lines
//   packages/mcp/src/tool-text.test.ts > get_app_logs: what was left out, each with the parameters that get it
// Scenario: More requests than the limit
//   packages/mcp/src/host.test.ts > get_network_requests: a captureNetwork session lists the requests since the last act_on_device call, redacted; the proxy is reset at release; off without it
//   packages/mcp/src/tool-text.test.ts > get_network_requests: what was left out, each with the parameters that get it
// Scenario: More rows than the limit
//   packages/mcp/src/host-appstate.test.ts > get_app_state db: one read-only query on a copy, rows capped, secret columns masked; write queries refused
// Scenario: More tests than one call lists
//   packages/mcp/src/tool-text.test.ts > list_tests: a cut list says how to narrow it; a whole one has no warning
// Requirement: Truthful tool annotations
// Scenario: Requests listed again and again
//   packages/mcp/src/host-network-fault.test.ts > set_network_faults: a delay-only rule whose upstream then fails is listed as faulted with status 0; get_network_requests calls restart nothing
//   packages/mcp/src/tool-text.test.ts > annotations: every tool's four hints are what the tool really does
// Scenario: Acquire a device
//   packages/mcp/src/tool-text.test.ts > annotations: every tool's four hints are what the tool really does
// Scenario: Install and launch
//   packages/mcp/src/tool-text.test.ts > annotations: every tool's four hints are what the tool really does
// Scenario: Fault rules
//   packages/mcp/src/tool-text.test.ts > annotations: every tool's four hints are what the tool really does
// Scenario: Reads that move a mark
//   packages/mcp/src/tool-text.test.ts > annotations: every tool's four hints are what the tool really does
// Requirement: Flat act_on_device action
// Scenario: Schema without unions
//   packages/mcp/src/host-action.test.ts > act_on_device schema: the action is one flat object with no oneOf, anyOf, allOf, const or $ref (every client passes it to its model unchanged)
//   packages/mcp/src/e2e.test.ts > stdio e2e: initialize, tools/list with strict schemas, get_server_info and list_tests; stdout carries only JSON-RPC; stdin closed exits 0
// Scenario: Every action and field
//   packages/mcp/src/host-action.test.ts > act_on_device schema: every action type and every field of every action is in it, generated from the planner's variants
//   packages/mcp/src/host-action.test.ts > act_on_device schema: each action's line names every field the action uses
//   packages/mcp/src/host-action.test.ts > act_on_device check: every example is a valid call of its type, for the per-type rule and for the planner's schema
// Scenario: Field sent as null
//   packages/mcp/src/host-action.test.ts > act_on_device check: a field given as null is left out; an optional target may be left out; nothing else is loosened
// Scenario: Several actions
//   packages/mcp/src/host-action.test.ts > act_on_device check: a field given as null is left out; an optional target may be left out; nothing else is loosened
//   packages/mcp/src/host-action.test.ts > act_on_device schema: every action type and every field of every action is in it, generated from the planner's variants
// Requirement: Invalid act_on_device calls say how to fix them
// Scenario: Field of another action
//   packages/mcp/src/host-action.test.ts > act_on_device check: an action that does not fit its type is refused, naming the type, the field and a valid one
//   packages/mcp/src/host-action.test.ts > act_on_device: over the wire, a flat action drives the device, and one that does not fit its type is an invalid: error with a valid call
// Scenario: Required field left out
//   packages/mcp/src/host-action.test.ts > act_on_device check: an action that does not fit its type is refused, naming the type, the field and a valid one
//   packages/mcp/src/host-action.test.ts > act_on_device: over the wire, a flat action drives the device, and one that does not fit its type is an invalid: error with a valid call
// Scenario: Target that is both or neither
//   packages/mcp/src/host-action.test.ts > act_on_device check: an action that does not fit its type is refused, naming the type, the field and a valid one
// Scenario: Field no action has
//   packages/mcp/src/host-action.test.ts > act_on_device: over the wire, a flat action drives the device, and one that does not fit its type is an invalid: error with a valid call
// Requirement: Refusals say what to do next
// Scenario: Action behind an opt-in
//   packages/mcp/src/host.test.ts > host-agent: the planner's policy refuses other apps, clearState, leaving the app, device settings and biometrics unless the user allows them
// Scenario: Another app
//   packages/mcp/src/host.test.ts > host-agent: the planner's policy refuses other apps, clearState, leaving the app, device settings and biometrics unless the user allows them
// Scenario: Install with clearState
//   packages/mcp/src/host.test.ts > install_app: installs a workspace build or the env app_file as the session app, then launches it; paths and clearState are guarded
// Scenario: Descriptions without policy
//   packages/mcp/src/tool-text.test.ts > the policy is in the refusal, not in every description: only a tool or argument behind an opt-in names it
// Requirement: Tool text budget
// Scenario: Text over the budget
//   packages/mcp/src/tool-text.test.ts > the tools stay cheap to load: name, description and input schema fit a byte budget, for the always-on tools, each group and act_on_device
// Scenario: Output schemas
//   packages/mcp/src/tool-text.test.ts > output schemas carry no descriptions: a field is named for what it holds, and the tool description says the rest
// Scenario: Budget of a selection
//   packages/mcp/src/tool-text.test.ts > the tools stay cheap to load with --tools ${selection.join(',')}: what tools/list sends fits the budget of the always-on tools and the groups named
// Requirement: Screenshot size and scale
// Scenario: Image at half the screen's size
//   packages/mcp/src/host-screenshot.test.ts > a sent screenshot says its pixel size and the factor that turns its pixels into screen units, for PNG and JPEG, in observe_device, act_on_device and wait_for_condition
//   packages/mcp/src/image-size.test.ts > image scale: image pixels times it are screen units; none when a size is unknown or the image is not the screen at one scale
// Scenario: Progressive JPEG
//   packages/mcp/src/image-size.test.ts > image size: real JPEGs, baseline, progressive and greyscale
//   packages/mcp/src/image-size.test.ts > image size: the frame header's own size, whatever it says and whatever comes before it
//   packages/mcp/src/image-size.test.ts > image size: real PNGs of any size
// Scenario: Header that cannot be read
//   packages/mcp/src/image-size.test.ts > image size: what cannot be read has no size (never a guess)
//   packages/mcp/src/host-screenshot.test.ts > a sent screenshot says its pixel size and the factor that turns its pixels into screen units, for PNG and JPEG, in observe_device, act_on_device and wait_for_condition
// Scenario: Image of another shape than the screen
//   packages/mcp/src/host-screenshot.test.ts > a sent screenshot says its pixel size and the factor that turns its pixels into screen units, for PNG and JPEG, in observe_device, act_on_device and wait_for_condition
//   packages/mcp/src/image-size.test.ts > image scale: image pixels times it are screen units; none when a size is unknown or the image is not the screen at one scale
// Scenario: Screenshot of act_on_device and wait_for_condition
//   packages/mcp/src/host-screenshot.test.ts > a sent screenshot says its pixel size and the factor that turns its pixels into screen units, for PNG and JPEG, in observe_device, act_on_device and wait_for_condition
// Scenario: Screenshot of a trace step
//   packages/mcp/src/trace.test.ts > screenshots: inline up to the cap, with the image's pixel size and its scale to the recorded screen; over it, not a PNG, refused or left out by the run: path and a note only
// Requirement: A smaller screenshot instead of none
// Scenario: Taken again smaller
//   packages/mcp/src/host-screenshot.test.ts > a screenshot over the limit is taken once more at a lower JPEG quality and sent, and the result says which quality
//   packages/devices/src/test/contract.test.ts > observeAtQuality asks the driver for the same observation at the JPEG quality it is given (1 to 100); observe keeps the driver's own
// Scenario: Driver without a lower quality
//   packages/mcp/src/host-screenshot.test.ts > a screenshot over the limit is not sent when it cannot be made smaller: no lower-quality call in the driver, still too big, a failed retake
// Scenario: Still over the limit
//   packages/mcp/src/host-screenshot.test.ts > a screenshot over the limit is not sent when it cannot be made smaller: no lower-quality call in the driver, still too big, a failed retake
// Scenario: Secret on the screen taken again
//   packages/mcp/src/host-screenshot.test.ts > a lower-quality retake that shows a secret value is not sent
// Scenario: Not going to be sent
//   packages/mcp/src/host-screenshot.test.ts > a screenshot over the limit is taken once more at a lower JPEG quality and sent, and the result says which quality
// Requirement: Automatic screenshot in observe_device
// Scenario: First observation
//   packages/mcp/src/host-screenshot.test.ts > observe_device without includeScreenshot sends the image on the first observation and when the foreground app changed; otherwise it sends the element list alone and says how to get the image
//   packages/mcp/src/host-screenshot.test.ts > autoScreenshot: first, app changed, sparse, and listed, in that order of precedence
// Scenario: List that describes the screen
//   packages/mcp/src/host-screenshot.test.ts > observe_device without includeScreenshot sends the image on the first observation and when the foreground app changed; otherwise it sends the element list alone and says how to get the image
// Scenario: Foreground app changed
//   packages/mcp/src/host-screenshot.test.ts > observe_device without includeScreenshot sends the image on the first observation and when the foreground app changed; otherwise it sends the element list alone and says how to get the image
// Scenario: Sparse list
//   packages/mcp/src/host-screenshot.test.ts > a sparse element list sends the screenshot every time: under 5 elements with a text or label, whatever else is listed
// Scenario: Asked for or refused
//   packages/mcp/src/host-screenshot.test.ts > observe_device without includeScreenshot sends the image on the first observation and when the foreground app changed; otherwise it sends the element list alone and says how to get the image
// Scenario: Screenshot another tool sent
//   packages/mcp/src/host-screenshot.test.ts > a screenshot another call sent counts: after act_on_device showed the screen, observe_device does not send the same app again
// Requirement: Sparse element list
// Scenario: Four lines of text and a grid of images
//   packages/mcp/src/host-screenshot.test.ts > a sparse element list sends the screenshot every time: under 5 elements with a text or label, whatever else is listed
// Scenario: Canvas
//   packages/mcp/src/host-screenshot.test.ts > a sparse element list sends the screenshot every time: under 5 elements with a text or label, whatever else is listed
//   packages/mcp/src/host-screenshot.test.ts > autoScreenshot: first, app changed, sparse, and listed, in that order of precedence
// Scenario: System UI and the status bar
//   packages/mcp/src/host-screenshot.test.ts > describedElements counts the listed elements with a text, label or hint in the app's own window: not an id alone, not System UI, not the iOS status bar
// Requirement: Tool names
// Scenario: Names say what they act on
//   packages/mcp/src/tool-names.test.ts > tool names: lower snake case, a verb first and what it acts on after it, short enough for a host\'s prefix
//   packages/mcp/src/tool-groups.test.ts > tool groups: the membership is the documented one, and every built-in tool is always on or in exactly one group
// Requirement: Retired tool names
// Scenario: Retired name
//   packages/mcp/src/tool-names.test.ts > tool names: a retired name is an unknown tool, not an alias
// Requirement: Texts name only registered tools
// Scenario: Stale name in a text
//   packages/mcp/src/tool-names.test.ts > tool names ${selection.join(',')}: every name in what a host loads (instructions, titles, descriptions, argument descriptions) is a tool this server exposes
//   packages/mcp/src/tool-names.test.ts > tool names: the sources (error texts, hints, next texts, comments) name only tools the server has
//   packages/mcp/src/tool-names.test.ts > tool names: skills, docs, READMEs and specs name only tools the server has
//   packages/mcp/src/tool-names.test.ts > tool names: the AndroidWorld benchmark allows only tools the server has
// Requirement: Tool groups
// Scenario: Default
//   packages/mcp/src/tool-groups.test.ts > tool groups: with no selection the server exposes all 24 tools, the always-on two first
//   packages/mcp/src/e2e.test.ts > stdio e2e: initialize, tools/list with strict schemas, get_server_info and list_tests; stdout carries only JSON-RPC; stdin closed exits 0
// Requirement: Tool group selection
// Scenario: Tests only
//   packages/mcp/src/tool-groups.test.ts > tool groups ${name}: tools/list holds exactly its tools and the two always-on ones; get_server_info and the instructions say which groups are on
//   packages/mcp/src/e2e.test.ts > stdio e2e: a server started with --tools tests serves the tests group and the two always-on tools, runs a test, and knows no device tool
//   packages/cli/src/mcp-command.test.ts > apollo-run mcp serve --tools tests serves exactly the tests group and the two always-on tools over stdio
// Scenario: Tool of a disabled group
//   packages/mcp/src/tool-groups.test.ts > tool groups: a tool of a disabled group is the protocol\'s unknown-tool error, and nothing runs
//   packages/mcp/src/e2e.test.ts > stdio e2e: a server started with --tools tests serves the tests group and the two always-on tools, runs a test, and knows no device tool
// Scenario: Debug without device
//   packages/mcp/src/tool-groups.test.ts > tool groups: the valid selections are tests, device, tests+device, device+debug and all; debug without device is refused
//   packages/mcp/src/tool-groups.test.ts > tool groups: createServer refuses a selection that cannot work, before it registers anything
//   packages/cli/src/mcp-command.test.ts > serve --tools: an unknown group, an empty one and debug without device are usage errors that list the groups; no server starts
// Requirement: Text follows the enabled groups
// Scenario: Instructions of a narrowed server
//   packages/mcp/src/tool-groups.test.ts > tool groups ${name}: tools/list holds exactly its tools and the two always-on ones; get_server_info and the instructions say which groups are on
//   packages/mcp/src/e2e.test.ts > stdio e2e: a server started with --tools tests serves the tests group and the two always-on tools, runs a test, and knows no device tool
// Scenario: No pointer at a missing tool
//   packages/mcp/src/tool-names.test.ts > tool names ${selection.join(',')}: every name in what a host loads (instructions, titles, descriptions, argument descriptions) is a tool this server exposes
//   packages/mcp/src/tool-groups.test.ts > tool groups: a description points at a tool of another group only when the server exposes it
//   packages/mcp/src/tool-groups.test.ts > tool groups: without the tests group, the refusal to type a secret names no tool the server lacks
//   packages/mcp/src/diagnose.test.ts > diagnose_setup: its next step names list_devices only on a server that exposes the device group
// Requirement: Server info reports the tool groups
// Scenario: Server info reports the groups
//   packages/mcp/src/tool-groups.test.ts > tool groups ${name}: tools/list holds exactly its tools and the two always-on ones; get_server_info and the instructions say which groups are on
//   packages/mcp/src/server.test.ts > get_server_info reports the workspace found from cwd, like the CLI
// Requirement: Installer writes the tool groups
// Scenario: Narrowed entry
//   packages/cli/src/mcp-command.test.ts > install --tools writes the groups into the entry of every client; another list updates it, none removes it; uninstall finds the entry whatever its --tools
//   packages/mcp/src/install/install.test.ts > ${client}: an entry with --tools is written as given, updated to another selection with every other byte kept, and uninstalled whatever its --tools
// Scenario: Another selection
//   packages/cli/src/mcp-command.test.ts > install --tools writes the groups into the entry of every client; another list updates it, none removes it; uninstall finds the entry whatever its --tools
//   packages/mcp/src/install/install.test.ts > ${client}: an entry with --tools is written as given, updated to another selection with every other byte kept, and uninstalled whatever its --tools
// Scenario: Uninstall
//   packages/cli/src/mcp-command.test.ts > install --tools writes the groups into the entry of every client; another list updates it, none removes it; uninstall finds the entry whatever its --tools
//   packages/mcp/src/install/install.test.ts > ${client}: an entry with --tools is written as given, updated to another selection with every other byte kept, and uninstalled whatever its --tools
// Requirement: Batched host actions
// Scenario: Filling a form in one call
//   packages/mcp/src/host-batch.test.ts > act actions: a whole sign-in form in one call; indices from the observation before it
// Scenario: A later target is gone
//   packages/mcp/src/host-batch.test.ts > act actions: an action whose element is gone stops the batch; earlier ones stay done
// Scenario: One action breaks the policy
//   packages/mcp/src/host-batch.test.ts > act actions: refused as a whole when one breaks the policy or holds a secret; action and actions are exclusive
// Requirement: Runs answered by the calling agent
// Scenario: No key
//   packages/mcp/src/e2e.test.ts > stdio e2e: with no model and no API key the calling agent answers: tests pass, fail and type a secret it never sees
//   packages/mcp/src/runs.test.ts > model: without a configured model or its key the calling agent decides; a model that can be called is used unless the call says host
// Scenario: An answer that does not fit
//   packages/mcp/src/e2e.test.ts > stdio e2e: with no model and no API key the calling agent answers: tests pass, fail and type a secret it never sees
//   packages/mcp/src/host-model.test.ts > an answer that does not fit names the field of the variant it chose, not every variant
// Requirement: Questions keep secrets
// Scenario: A secret on the screen
//   packages/mcp/src/e2e.test.ts > stdio e2e: with no model and no API key the calling agent answers: tests pass, fail and type a secret it never sees
// Requirement: Waiting for the calling agent
// Scenario: A slow answer
//   packages/runner/src/run-test.test.ts > a model client can pause the test's timeout while it waits for an answer from outside the run
// Scenario: Nobody answers
//   packages/mcp/src/runs.test.ts > model host: a question nobody answers stops the run and gives the device back
// Requirement: Points in later batched host actions are checked
// Scenario: Point on an element that is still there
//   packages/mcp/src/host-batch.test.ts > act actions: a point of a later action runs while the element it named is still there
// Scenario: Point picked on a screen that is gone
//   packages/mcp/src/host-batch.test.ts > act actions: a point of a later action is refused once the screen changed under it
// Scenario: Repeated swipe on a scrolling list
//   packages/mcp/src/host-batch.test.ts > act actions: a later swipe at a point runs while its scroll container is in place; a tap on the moved row does not
// Scenario: Swipe after the window was laid out again
//   packages/mcp/src/host-batch.test.ts > act actions: a later swipe runs on a root view that was laid out again; a tap there does not
// Requirement: Host capture on Android records plain HTTP
// Scenario: HTTPS in a captured session
//   packages/mcp/src/host.test.ts > get_network_requests: a captureNetwork session lists the requests since the last act_on_device call, redacted; the proxy is reset at release; off without it
// Scenario: A rule for HTTPS
//   packages/mcp/src/host-network-fault.test.ts > set_network_faults: refused without the network-faults opt-in (naming it), without capture, and for invalid rules
// Scenario: A rule without a scheme for an HTTPS server
//   packages/mcp/src/host-network-fault.test.ts > set_network_faults: on Android a rule for a server seen only over HTTPS is refused; http:// is always taken
// Scenario: A bug report of a session with HTTPS traffic
//   packages/mcp/src/host-report.test.ts > export_bug_report: a captureNetwork session lists its failed requests, redacted
// Scenario: Waiting for an HTTPS request
//   packages/mcp/src/host.test.ts > get_network_requests: a captureNetwork session lists the requests since the last act_on_device call, redacted; the proxy is reset at release; off without it
// Requirement: Exploration skill
// Scenario: Seen once
//   packages/mcp/src/install/install.test.ts > apollo-explore-app states its rules: a bug is confirmed from a fresh start, no harm, no test that would pass
// Requirement: Explored bugs become failing tests
// Scenario: A crash is found
//   packages/mcp/src/install/install.test.ts > apollo-explore-app states its rules: a bug is confirmed from a fresh start, no harm, no test that would pass
//   packages/mcp/src/host-record.test.ts > stepsOf: stopping an app and launching it again right after is one step, else each act is its own
// Scenario: A bug no test can check
//   packages/mcp/src/install/install.test.ts > apollo-explore-app states its rules: a bug is confirmed from a fresh start, no harm, no test that would pass
// Requirement: Exploration does no harm
// Scenario: An irreversible action
//   packages/mcp/src/install/install.test.ts > apollo-explore-app states its rules: a bug is confirmed from a fresh start, no harm, no test that would pass
// Requirement: Saved restart is one step
// Scenario: Restart recorded
//   packages/mcp/src/host-record.test.ts > stepsOf: stopping an app and launching it again right after is one step, else each act is its own
// Requirement: Saved checks are tried on the screen
// Scenario: A check that would pass with the bug
//   packages/mcp/src/host.test.ts > save_as_test: the session\'s steps become a compiling YAML test in the tests dir; masked values, paths and overwrites are guarded
// Requirement: The host is told what the device cannot do
// Scenario: Real iPhone
//   packages/mcp/src/host-batch.test.ts > act actions: an action the device cannot do is named by acquire_device and refused before anything runs
//   packages/devices/src/test/unsupported-actions.test.ts > iOS: the simulator has no network switch; a real device also has no permissions or Face ID
// Scenario: Batch
//   packages/mcp/src/host-batch.test.ts > act actions: an action the device cannot do is named by acquire_device and refused before anything runs
// Scenario: Wireless debugging
//   packages/mcp/src/host-batch.test.ts > act actions: the network switch refused over adb connect says why
//   packages/devices/src/test/unsupported-actions.test.ts > Android over the network (adb connect, wireless debugging): no network switch either
// Requirement: The limit of acquire_device fits a slow driver start
// Scenario: A slow iOS simulator launch
//   packages/mcp/src/host.test.ts > host-agent: a driver that takes 230 s to start is leased on an iOS simulator, and refused on a device with no runner launch
//   packages/mcp/src/host.test.ts > host-agent: acquire_device waits as long as a driver of the device may take to start: an iOS simulator\'s launch and a raised readiness budget are added
//   packages/devices/src/test/readiness.test.ts > iOS: the time simctl takes to launch the runner does not count against the readiness budget
// Scenario: A raised readiness budget
//   packages/mcp/src/host.test.ts > host-agent: acquire_device waits as long as a driver of the device may take to start: an iOS simulator\'s launch and a raised readiness budget are added
// Scenario: A device another process holds
//   packages/mcp/src/host.test.ts > host-agent: acquire_device waits as long as a driver of the device may take to start: an iOS simulator\'s launch and a raised readiness budget are added
//   packages/mcp/src/host.test.ts > host-agent: the limit on a driver\'s start begins when the device is held, not when the wait for it began
// Scenario: A wait before the start
//   packages/mcp/src/host.test.ts > host-agent: the limit on a driver\'s start begins when the device is held, not when the wait for it began
//   packages/devices/src/test/pool.test.ts > startSignal bounds the creation of the driver instead of the signal of the wait
// Requirement: acquire_device reports progress
// Scenario: A slow driver start
//   packages/mcp/src/host.test.ts > host-agent: acquire_device sends progress while it waits for a device and while its driver starts
// Scenario: No progress token
//   packages/mcp/src/host.test.ts > host-agent: acquire_device sends no progress to a call that did not ask for it
// Requirement: A part-read screen does not show that an element is gone
// Scenario: Gone on a part-read screen
//   packages/mcp/src/host-wait.test.ts > wait_for_condition gone: an element absent from a screen read only in part is not gone
//
// Requirement: install_app reports progress
// Scenario: A long install
//   packages/mcp/src/host.test.ts > host-agent: install_app sends progress while the build installs, and none to a call that did not ask
// Scenario: An install without a progress token
//   packages/mcp/src/host.test.ts > host-agent: install_app sends progress while the build installs, and none to a call that did not ask
// Requirement: An exiting server leaves no driver process running
// Scenario: A second signal
//   packages/mcp/src/stdio.test.ts > a second signal (${second}) leaves no driver process running
//   packages/devices/src/test/exit.test.ts > a process that exits on a signal leaves nothing its drivers run
// Requirement: Devices of an adb server on another computer
// Scenario: Listed
//   packages/mcp/src/host.test.ts > host-agent: a device behind an adb server on another computer is not listed as ready, and a reachable one is preferred
// Scenario: The only device
//   packages/mcp/src/host.test.ts > host-agent: acquire_device still tries a device behind a server that counts as remote, as its name may reach this computer
// Scenario: Listed behind a tunnel
//   packages/mcp/src/host.test.ts > host-agent: list_devices does not call a device of a tunneled adb server ready
// Scenario: A nearer device still booting
//   packages/mcp/src/host.test.ts > host-agent: acquire_device waits for a booting device rather than take a remote server's ready one, as a run does
// Scenario: A nearer device used by a run
//   packages/mcp/src/host.test.ts > host-agent: a remote server's device is no free one while a run uses a nearer one
// Requirement: A signal during the shutdown lets the devices be released
// Scenario: A signal after stdin closed
//   packages/mcp/src/stdio.test.ts > a signal during the shutdown (${first}, then SIGTERM) lets a release under way finish before the exit
// Scenario: A release that does not finish
//   packages/mcp/src/stdio.test.ts > a second signal (${second}) leaves no driver process running
// Requirement: A gone wait takes two readings
// Scenario: A list caught while it reloads
//   packages/mcp/src/host-wait.test.ts > wait_for_condition gone: one reading without the element is not enough (a list caught while it reloads)
// Scenario: A screen with no element
//   packages/mcp/src/host-wait.test.ts > wait_for_condition gone: a screen with no element is no reading of it
// Requirement: A first signal lets the calls finish
// Scenario: A call that ends after its driver is released
//   packages/mcp/src/stdio.test.ts > a first ${signal} lets a call finish although its driver is released sooner
// Requirement: Giving a device back and stopping a recording report progress
// Scenario: A release that starts a driver again
//   packages/mcp/src/host-recording.test.ts > record_screen stop and release_device send progress while a slow recorder or driver is given time
// Scenario: A recorder that does not stop
//   packages/mcp/src/host-recording.test.ts > record_screen stop and release_device send progress while a slow recorder or driver is given time
//
// Requirement text with no scenario of its own: SIGHUP and SIGINT (stdio.test.ts > ${signal} shuts the
// server down gracefully), no secret value in results (runs.test.ts > secrets: env secret values never
// appear in results; ...), the output cap (trace.test.ts > output cap: ...) and `uninstall`
// removing only its entry (cli mcp-command.test.ts > uninstall removes the entry and keeps the rest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** The repo root: this file runs as packages/mcp/dist/mcp-spec.test.js. */
const repo = path.resolve(here, '..', '..', '..');
/** This file, as the map names it. */
const SELF = 'packages/mcp/src/mcp-spec.test.ts';
/** The spec (the add-mcp-server change is archived into it). */
const SPECS = ['openspec/specs/mcp-server/spec.md'];
/**
 * An unarchived change's delta for the spec: its ADDED requirements follow the spec's, and its
 * MODIFIED ones replace theirs in place (archiving does the same, so the map holds either way).
 */
const DELTA = 'openspec/changes/name-and-group-mcp-tools/specs/mcp-server/spec.md';

/** The spec's requirements in order, each with its scenario names. */
function requirementsOf(text: string): { name: string; scenarios: string[] }[] {
  const out: { name: string; scenarios: string[] }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const r = /^### Requirement: (.+)$/.exec(line);
    const s = /^#### Scenario: (.+)$/.exec(line);
    if (r) out.push({ name: r[1]!.trim(), scenarios: [] });
    else if (s && out.length > 0) out[out.length - 1]!.scenarios.push(s[1]!.trim());
  }
  return out;
}

/** The delta's requirements under `## <section> Requirements`. */
function deltaSection(text: string, section: 'ADDED' | 'MODIFIED'): string {
  const start = text.search(new RegExp(`^## ${section} Requirements`, 'm'));
  if (start < 0) return '';
  const rest = text.slice(start + 1);
  const end = rest.search(/^## /m);
  return end < 0 ? rest : rest.slice(0, end);
}

/** `s` as regular expression source that matches it literally. */
const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('every scenario of the mcp-server spec maps to tests that exist', async () => {
  const specPath = SPECS.find((p) => existsSync(path.join(repo, p)));
  assert.ok(specPath, `no spec at ${SPECS.join(' or ')}`);
  const requirements = requirementsOf(await readFile(path.join(repo, specPath), 'utf8'));
  if (existsSync(path.join(repo, DELTA))) {
    const delta = await readFile(path.join(repo, DELTA), 'utf8');
    for (const modified of requirementsOf(deltaSection(delta, 'MODIFIED'))) {
      const at = requirements.findIndex((r) => r.name === modified.name);
      assert.ok(at >= 0, `MODIFIED requirement ${modified.name} is in the spec`);
      requirements[at] = modified;
    }
    for (const added of requirementsOf(deltaSection(delta, 'ADDED'))) {
      assert.ok(!requirements.some((r) => r.name === added.name), `ADDED requirement ${added.name} is new`);
      requirements.push(added);
    }
  }
  const scenarios = requirements.flatMap((r) => r.scenarios.map((s) => `${r.name} / ${s}`));
  let requirement = '';
  assert.ok(scenarios.length >= 50, `${scenarios.length} scenarios`);

  const lines = (await readFile(path.join(repo, SELF), 'utf8')).split(/\r?\n/);
  // The header comment block: the map. Everything after it is code.
  const headerEnd = lines.findIndex((line) => !line.startsWith('//'));
  const map = new Map<string, { file: string; name: string }[]>();
  let current: { file: string; name: string }[] | undefined;
  for (const line of lines.slice(0, headerEnd)) {
    const r = /^\/\/ Requirement: (.+)$/.exec(line);
    const s = /^\/\/ Scenario: (.+)$/.exec(line);
    const ref = /^\/\/ {3}(\S+) > (.+)$/.exec(line);
    if (r) requirement = r[1]!.trim();
    else if (s) map.set(`${requirement} / ${s[1]!.trim()}`, (current = []));
    else if (ref && current) current.push({ file: ref[1]!, name: ref[2]!.replace(/\\'/g, "'") });
  }
  assert.deepEqual([...map.keys()], scenarios, 'the map lists every scenario, under its requirement, in spec order, and nothing else');

  const sources = new Map<string, string>();
  for (const [scenario, refs] of map) {
    assert.ok(refs.length > 0, `${scenario}: no test`);
    for (const { file, name } of refs) {
      if (!sources.has(file)) {
        // This file is searched below its header only: the header names every test.
        const body = file === SELF ? lines.slice(headerEnd).join('\n') : await readFile(path.join(repo, file), 'utf8');
        sources.set(file, body.replace(/\\'/g, "'"));
      }
      // The declaration: `test(` or `it(` whose first argument is exactly this name, in any quotes.
      const declared = new RegExp(`\\b(?:test|it)\\(\\s*(['"\`])${literal(name)}\\1`);
      assert.ok(declared.test(sources.get(file)!), `${scenario}: no test(${JSON.stringify(name)}) declared in ${file}`);
    }
  }
});
