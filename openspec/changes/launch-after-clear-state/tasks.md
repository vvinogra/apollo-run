## 1. Launch after clearing state
- [x] 1.1 Force-stop the app and wait for its activities to close before `pm clear`
- [x] 1.2 Tests on a fake device: waits (also for another app's screen), gives up after 10 s, no stop or wait without `clearState`
