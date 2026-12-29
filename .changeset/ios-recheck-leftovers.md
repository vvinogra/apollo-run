---
'apollo-run': patch
---

On iOS, typing into a field the app hides is no longer refused when no keyboard is up; with no field on screen the action says it saw nothing take the input. The hint to erase an iPad simulator now shows with the default readiness budget, and a test run and `record_screen` wait 55 s for a recording to stop.
