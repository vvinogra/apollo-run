---
'apollo-run': patch
---

iOS fixes:

- A `launch_app` that loses the driver now passes on what XCTest said, for example that the app exited as it started.
- `input_text` with a tab, a Return or a delete now checks what follows it too, and reports when the next field kept only part of it.
- On a deep screen with no field to type into, typing now says that nothing was seen to take the keys. So do keys sent to the home screen.
- A button on the bar over the keyboard, such as Done, is listed on iOS 26 again.
- On a real iPhone, a system app that hangs as it starts is now stopped, where devicectl lists it.
- The simulator runner has a bundle id of its own, so one installed for a real-device build without a launch screen is not reused.
- The advice when a simulator's runner will not start now tries a restart before erasing it, and the refusal to clear an unread field says what else to do.
- Home now waits for the app to leave, so the next step is less often judged against it.
- `release_device` and `record_screen` stop now send progress while they wait.
