## 1. Leave the app by default
- [x] 1.1 `stay_in_app` in the test schema and the compiled test
- [x] 1.2 The runner lets tests leave the app, live and replayed, unless the test sets `stay_in_app`
- [x] 1.3 The planner is told when another app comes in front; planner and verifier prompts
- [x] 1.4 Tests, docs and skills
- [x] 1.5 Checked on an Android 14 emulator with a real permission dialog, and an app that closes or crashes
- [x] 1.6 After a partial replay the live planner is told what was already done (found in 1.5)
- [x] 1.7 A dialog a step opened is answered before an assert that needs the app (found when 1.5 was repeated)
- [x] 1.8 The same on iOS, where the app stays the foreground app under a system alert (found on an iOS 18.6 simulator)
