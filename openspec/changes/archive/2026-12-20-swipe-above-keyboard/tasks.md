## 1. Swipes above the keyboard and fewer actions
- [x] 1.1 `keyboardTop` from the hierarchy (IME package on Android, keyboard role on iOS; docked in the lower three quarters)
- [x] 1.2 `intentToAction` swipe: region cut to the part above the keyboard (`aboveKeyboard`)
- [x] 1.3 `IME_PACKAGE` shared from the agent package; the MCP host imports it
- [x] 1.4 Planner prompt: `<efficiency>` rules; stagnation case B points to them
- [x] 1.5 Tests: keyboard found on Android and iOS, ignored when not docked, sizeless or off screen; swipes with and without a target stay above it; unchanged without a keyboard
