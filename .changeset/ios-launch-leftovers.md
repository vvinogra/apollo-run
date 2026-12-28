---
'apollo-run': patch
---

On iOS, an app that hangs as it starts no longer leaves the driver answering nothing: the app is stopped, the driver restarted and the step fails. Launching an app that is not installed says so instead of reporting a lost driver connection. A restarted driver keeps the locale it was told and what the appearance and orientation were, so a real iPhone launches in the same language afterwards and gets them put back.
