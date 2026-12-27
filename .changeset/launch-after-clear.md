---
'apollo-run': patch
---

Android: `launch_app` with `clearState` no longer fails now and then with "not in front after 10s". Clearing the data of an app that was still open made Android kill the app's processes a second later, including the one just launched. The driver now closes the app before it clears the data, and waits for any other screen in its task, such as a permission dialog or a picker, to close before it launches.
