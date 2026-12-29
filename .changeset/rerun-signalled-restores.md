---
'apollo-run': patch
---

A second SIGHUP, which a closing terminal sends right after the first, can no longer leave a device setting changed (such as dark mode). A signal that arrived just as the restoring command started ended that command; a command that puts a setting back, cleans up or resets a device is now run again when that happens.
