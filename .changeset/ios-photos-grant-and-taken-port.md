---
'apollo-run': patch
---

On the iOS simulator, granting `photos` with `set_permissions` now gives the app access: before, it was reported as granted and the app still asked. A session whose driver port was taken by another process after the driver died no longer fails every call with `UNAUTHENTICATED`: the driver is restarted, on another port where needed.
