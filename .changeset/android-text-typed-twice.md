---
"apollo-run": patch
---

Android `input_text` no longer reports success when the start of the text arrived twice (seen as
`qa@qa@example.com` on a heavily loaded emulator). It waits for the field to stop changing before it
types again, and sets a doubled text to what was asked, or fails. Rebuild a driver you build yourself.
