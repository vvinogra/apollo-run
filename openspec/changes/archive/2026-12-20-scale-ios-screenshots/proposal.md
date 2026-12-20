## Why
The Android driver sends every screenshot at 0.7 of the screen's pixels. The iOS driver sends the capture as XCTest gives it: 1179 x 2556 pixels on an iPhone 16, three times the 393 x 852 points its coordinates are in. Every one of those screenshots goes to the planner and the grounder, into the test's artifacts and the report viewer, and to a coding agent through the MCP `observe` tool.

Anthropic's API bills an image by its 28 x 28 pixel patches. Models before Claude 4.7 first scale an image down to 1568 pixels on the long edge, so the extra pixels were only sent. Claude 4.7 and later, which apollo uses by default, take up to 2576 pixels: there the native iPhone 16 capture costs 43 x 92 = 3956 image tokens, against 26 x 56 = 1456 at 723 x 1568.

## Who reads a screenshot
Nothing that reads a screenshot needs its native size. Traced before the change, every consumer either never looks inside the image or works per axis in normalised coordinates or points:

- The grounder's visual answer is a point normalised to 0-1000 per axis, converted with the screen size in points (`normalizedToPoint`); the planner names elements by index. No consumer multiplies by a pixels-per-point factor, and nothing calls `GetDeviceScale`.
- The stability check, the agent's no-progress fingerprint and the events' `hash` compare screenshots byte for byte, within one run of one driver.
- Assertions, the keyboard check and the validator read the hierarchy and the screen size in points.
- A screenshot that may show a secret or a remembered value is withheld whole; nothing draws on it.
- The replay cache keys on the screen size in points; an action's `before` / `after` hashes are stored and never compared on replay.
- The report viewer shows the image scaled by CSS and draws nothing over it; the recording is `simctl`'s, not the driver's.
- The MCP host attaches the bytes as they are, with a byte limit.

## What Changes
- **iOS driver.** One rule, `ScreenshotSize.scaled`, for every screenshot the driver sends (`GetScreenshot`, `GetScreenshotAndHierarchy`, `GetRawScreenshot` and the stream): a capture whose long edge is at most 1568 pixels is sent as it is; a larger one is scaled so its long edge is 1568, the other edge by the same factor, rounded to the nearest pixel, and drawn with high-quality interpolation before JPEG encoding. An iPhone 16 screenshot becomes 723 x 1568. It is a fixed rule in the driver, like Android's constant: no request field, no protocol change.
- **`GetRawScreenshot` follows the same rule.** The stability check then compares the pixels the agent is shown next, and each poll has fewer pixels to encode, send and hash. The same capture still gives the same bytes.
- **Screen size.** `screenWidth` / `screenHeight` stay in points: taps and element bounds use them.
- **The contract is written down.** A screenshot shows the whole screen at a size the driver chooses; a position on it maps to the screen per axis (`x * screen.width / imageWidth`).

A simulator that has an older runner needs nothing: the host installs its own runner bundle, checked against its pinned hash, every time a session starts, before it launches it.

## Out of scope
- The Android driver: it keeps its 0.7 scale (756 x 1680 for a 1080 x 2400 screen, slightly over the limit used here).
- A request field to choose the size, and any change to `proto/apollo/driver.proto` beyond a comment: no consumer needs to choose.
- `packages/mcp` (it reports the real size of the image it attaches, in another change), the JPEG quality, and the token estimate per image.
- The websocket code left from finalrun in `XCViewHierarchyManager.swift`: nothing calls it.
- No upstream issue: the finding comes from this project's own review against agent-tool guidance.

## Impact
- Code: `drivers/ios` (`ScreenshotScaling.swift`, the four call sites in `GrpcDriverServer.swift`, the Xcode project), tests in `packages/devices`, `drivers/README.md`.
- Specs: `device-drivers`, new requirements "iOS screenshot size", "Screen size is not the image size" and "Runner installed at every session".
- An iOS screenshot in the artifacts, the report and the MCP `observe` result is smaller in pixels and bytes. Screenshot hashes in events differ from those of an older runner for the same screen; nothing compares them across runs.
