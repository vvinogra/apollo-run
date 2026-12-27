---
'apollo-run': patch
---

Network capture no longer breaks what it records. On Android the capture leaves HTTPS alone, because apps do not trust the certificate it could use: the app's HTTPS works as without capture, only plain HTTP is recorded, the run warns once, and each test's result and the report's Network panel name the servers that were not recorded. Capture now also starts when mitmdump keeps its output buffered (Homebrew mitmdump 12), `doctor` starts mitmdump instead of only asking its version, and a multi-device test captures every Android device into its `network.har`.
