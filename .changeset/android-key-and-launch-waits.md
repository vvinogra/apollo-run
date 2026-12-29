---
"apollo-run": patch
---

Android: Back, Home, hiding the keyboard and `launch_app` wait at most 5 s, not 10, for a screen that
never goes idle. A screen that stays busy for more than 5 s now gets its key, or is reported as
launched, while still busy. Rebuild a driver you build yourself.
