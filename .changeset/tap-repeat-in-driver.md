---
'apollo-run': patch
---

A double tap now lands as one. The Android and iOS drivers make the taps of a repeated tap themselves (80 ms apart on Android, back to back on iOS, as XCTest's own double tap), so the gap no longer depends on how long a request takes (about 275 ms on an iOS 26 simulator). A driver built before this change still gets one request for each tap.
