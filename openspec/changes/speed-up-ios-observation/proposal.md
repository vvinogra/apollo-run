## Why
On iOS each action's settle polled full-resolution JPEG screenshots over the wire, and every observation looked the foreground app up three times (each asks every known app for its state), read its frame twice, and made three separate SpringBoard queries for alerts, sheets and popovers that are almost never there. XCUITest queries cost 100 to 500 ms each.

## What Changes
- The iOS driver implements `ObserveWhenStable` and advertises `observe_when_stable`. Frames are compared on the device as 160 px greyscale thumbnails with the Android driver's tolerance. The settled frame is returned at full size and the requested quality (screenshots keep their scale), with the hierarchy.
- An observation looks the foreground app up once and reads its frame once. One query checks SpringBoard for an alert, sheet or popover, and the detailed lookups run only when it finds one.

## Impact
- `drivers/ios/apollo-ios-test` (`GrpcDriverServer.swift`, `Utils.swift` StableScreen, `XCViewHierarchyManager.swift`), native source tests.
- Spec: `device-drivers`, new requirement "iOS observation cost".
