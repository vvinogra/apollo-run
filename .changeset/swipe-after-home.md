---
'apollo-run': patch
---

Android: a swipe, drag or tap soon after Home no longer fails with "UiAutomation refused input event". Android can drop a touch that lands 500 ms after the Home key, so the driver now waits for that moment to pass when a gesture would overlap it (at most 0.6 s, and only right after Home).
