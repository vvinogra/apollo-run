## 1. Restart
- [x] 1.1 Android stops the app before the launch intent; contract test
- [x] 1.2 iOS launches through XCTest's `launch()` always
- [x] 1.3 Checked on an Android emulator and an iOS simulator: a new process id after `launch_app`
- [x] 1.4 Device test in CI: repeated launches on Android each get a new process that stays in front
