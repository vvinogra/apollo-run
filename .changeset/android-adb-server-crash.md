---
"apollo-run": patch
---

Android: ending the network capture while the app is still connecting through it no longer crashes
this computer's adb server (`protocol fault (couldn't read status)`, which dropped the connection to
every device). Releasing a session that set a location now puts the mock location app-op back in the
mode it had when the device listed none, not in `default`. The screen settle wait no longer runs past
its time limit when the poll interval is very long (rebuild a driver you build yourself).
