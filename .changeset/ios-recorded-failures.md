---
'apollo-run': patch
---

The iOS driver reports an action XCTest cannot do as failed again instead of passed: a deep link, location or appearance change on a real iPhone, and launching or switching apps, home, rotate, back and pinch. On a screen too deep for XCTest, pinch now says why it fails. Launching an app that is not installed no longer leaves the driver answering nothing: the runner is restarted and the step fails.
