---
'apollo-run': patch
---

Android: apollo-run and `scrcpy` now run the same `adb`, the one apollo-run resolves. With an adb server on another computer, the driver and screen recording now connect to that computer, where `adb` opens its ports (start the server with `adb -a`; recording needs an IPv4 address). The connection to the on-device driver no longer goes through `http_proxy`.
