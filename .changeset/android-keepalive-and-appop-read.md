---
"apollo-run": patch
---

Android: a driver call that stays quiet for half a minute no longer loses its connection (the
on-device server rejected the host's keepalive pings; rebuild a driver you build yourself). A failed
`appops get` while a session is released no longer leaves the driver allowed to mock locations.
