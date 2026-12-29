---
'apollo-run': patch
---

The iOS driver starts on an iPad simulator (erase one that ran an earlier version). On iOS, `input_text` and `erase_text` with a count fail when no field has the keyboard, a web editor can be cleared, a password field that took nothing says it reads as before, and `install_app` no longer times out after a cancelled launch.
