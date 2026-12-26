---
'apollo-run': patch
---

A tap with `repeat` now taps that many times on Android and iOS. Both drivers tapped once per request and ignored the count, so a double tap ("tap it twice quickly") was a single tap.
