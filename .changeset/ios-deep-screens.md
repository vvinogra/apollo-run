---
'apollo-run': patch
---

The iOS driver reads screens whose views are nested 60 deep or more (common in React Native apps), where it returned an empty tree or stopped. Swipes, drags and long presses no longer wait for XCTest to find the app, which also makes them faster. Taps in an app drawn in landscape now land where the view tree says.
