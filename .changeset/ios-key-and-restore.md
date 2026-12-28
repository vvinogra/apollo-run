---
'apollo-run': patch
---

On iOS, `press_key` with `enter` or `delete` now reaches the app: it answered success and did nothing. A driver that died before release is restarted first, so the appearance and orientation the session changed are still put back.
