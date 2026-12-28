---
'apollo-run': patch
---

Fixed: on a simulator that had just booted on a slow Mac, the iOS driver could give up with `grpc_unreachable` while the simulator was still launching its XCTest runner. The 60 s readiness budget now counts from when the runner is running, and the launch itself is waited for up to 5 minutes. `--debug` shows how long each driver took to become ready. The driver's start timeout now says to raise `APOLLO_READINESS_TIMEOUT_MS`, `apollo-run help environment` lists it, and a real iPhone or iPad reads it too.
