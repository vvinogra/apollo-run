---
'apollo-run': patch
---

Android: apollo-run and `scrcpy` now run the same `adb`, the one apollo-run resolves. With an adb server on another computer, a driver that does not answer and a screen recording that fails now say why, and a recording that wrote no video is reported instead of passing. The connection to the on-device driver no longer goes through `http_proxy`. On Windows, the `adb` on `PATH` now comes before an `adb.exe` in the current directory.
