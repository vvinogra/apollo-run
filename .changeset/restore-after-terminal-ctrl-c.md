---
'apollo-run': patch
---

Ctrl-C in a terminal, and closing the terminal, no longer leave a device's language, permissions or rotation changed: the processes the driver keeps running no longer receive the terminal's signal. An Android driver whose instrumentation died mid-run is replaced so the settings can be put back, a permission change it cannot read back now fails, and auto-rotate is no longer left off after a run that rotated. A forced exit (a second Ctrl-C) now prints what stayed changed.
