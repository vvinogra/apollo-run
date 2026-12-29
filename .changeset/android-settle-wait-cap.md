---
"apollo-run": patch
---

The Android settle wait now ends at its cap. A screen that sent events between two frames could hold it
for as long again as they went on, and one that never went idle added up to 10 s per element read (a
5 s wait could take 21 s; about a second past the cap is now the wait for quiet). Rebuild a driver you
build yourself.
