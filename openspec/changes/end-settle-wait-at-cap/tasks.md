## 1. Driver

- [x] 1.1 Give up on the quiet check instead of sleeping past its timeout
- [x] 1.2 Bound the wait before each tree read by what the cap leaves

## 2. Tests

- [x] 2.1 JVM tests that fail without the two bounds
- [ ] 2.2 Smoke checks on the emulator: events during a 40 s poll, and a screen that is never idle
