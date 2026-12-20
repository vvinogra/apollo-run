# @apollo-run/runner

Runs tests and suites: budgets, retries and flake tagging, sharding across devices, artifacts, JUnit XML and exit codes.

See `openspec/specs/` for the requirements this package implements.

`runFromOptions` (`src/run-from-options.ts`) is one whole `apollo-run run`: find the workspace, plan the
run, load the models config, wire the replay cache, lease devices from the caller's pool (one per
role for a multi-device test), install the env's app build on them, run the suite and write the
reports. The CLI and the MCP server both call it, so a run started by an agent is the same run as
one started from a terminal. The models config loader (`loadModelsConfig`), the per-test events
sink (`jsonlSink`), `hashAppBuild` and the app installer (`appInstaller`, `AppInstallError`) live
here for the same reason.

`runDoctor` (`src/doctor.ts`) checks what testing on this machine needs (Node.js, workspace and env
files, models and provider keys by name, driver install consent, adb, the Android SDK, devices,
driver builds, scrcpy, Xcode, simulators, devicectl, the iOS runners, mitmdump) and returns each
check as ok, warn, fail or skip with a fix. It only runs version and list commands, through the
injected Runner with argument arrays and timeouts, and the whole diagnosis has a deadline (60 s):
what finished by then is returned, and each unfinished group adds a `<group>-timed-out` check. The
MCP `diagnose` tool calls it (the CLI has no `doctor` command yet).
