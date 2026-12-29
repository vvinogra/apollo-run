---
"apollo-run": patch
---

Stopping an iOS simulator recording no longer fails on a slow Mac: `simctl` is not signalled before it records and gets 30 s to write the video. A driver lost while release restores a session's settings is now replaced, so they are still put back.
