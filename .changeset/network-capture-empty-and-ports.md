---
'apollo-run': patch
---

Network capture says when it may be missing requests and no longer fails on a taken port: a run without `--platform`
warns that iOS tests are not captured, an empty capture says that an app which ignores the system proxy (Dart and
Flutter) is not seen, and a port the Android device already uses is replaced by another.
