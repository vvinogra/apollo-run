No bead ids: this checkout has no beads database.

## 1. Who depends on the image's size
- [x] 1.1 Trace every consumer of the iOS screenshot, the reported screen size and `GetDeviceScale` (agent, stability check, assertions, secret masking, replay cache, report viewer, recording, MCP host); none assumes a fixed pixels-per-point factor
- [x] 1.2 Test: the on-device smoke test reads the screenshot's real size from its header and prints size, bytes and read time

## 2. The iOS driver scales what it sends
- [x] 2.1 `ScreenshotSize.scaled` (pure) and `ScreenshotEncoder.jpegData` in `drivers/ios/apollo-ios-test/ScreenshotScaling.swift`; the four screenshot paths of `GrpcDriverServer.swift` use it; the file is in the Xcode project
- [x] 2.2 Test: the Swift rule, built with the host's `swiftc`, against a table of screens; the same table against the copy the on-device test uses
- [x] 2.3 Test: the source check that no screenshot path encodes a capture itself
- [x] 2.4 Test: on the iOS simulator in CI, the driver's screenshot is the rule's size for the simulator's native size

## 3. The runner on a simulator is the host's
- [x] 3.1 Confirm how a simulator gets the new runner: installed at every session start, checked against the pinned hash; no version constant to change
- [x] 3.2 Test: two sessions on one simulator each install the runner before launching it

## 4. Docs
- [x] 4.1 `drivers/README.md`, the `Observation` type and the proto comment say what size a screenshot has and how to map a position on it
- [x] 4.2 Test: `npm run spec:validate` passes with the new requirement
