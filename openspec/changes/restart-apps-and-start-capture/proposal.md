## Why
Two faults showed in a trial of exploring an app with the host tools. `launch_app` is described as "launch or restart", but on Android it cleared the app's screens and kept its process, and on iOS it did nothing to an app already in front. A test that restarts the app to see whether something was saved passed on what was still in memory. And network capture did not start with mitmdump 12.3.1: mitmdump's "listening" line stayed in Python's output buffer, so apollo-run waited 15 s and gave up.

## What Changes
- `launch_app` always starts a new process, on Android and iOS.
- mitmdump writes each log line at once, through a small addon every capture loads.

## Impact
- `packages/devices`, `drivers/ios`, `packages/network`.
- **Existing tests:** a step that launches an app that is already running now loses what the app held only in memory (an unsaved form, a session never written to disk), and on Android its alarms, jobs and notifications, as "Force stop" does. On iOS the app also returns to its first screen, which on Android it did before. A step that comes back to the app with `launch_app` after leaving it is affected in the same way on Android; on iOS it already restarted the app.
- **Replay cache:** the runner keeps no app alive on purpose. Cached `launch_app` actions stay valid and are sent as before. An iOS step cached from an app in front may find another screen, which is a cache miss: the step runs live once.
