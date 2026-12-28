---
'apollo-run': patch
---

A system dialog left open on an iOS simulator, such as a permission prompt a stopped test never answered, no longer stops the next runs from starting. The driver closes it and starts again, and the app can ask for the permission again. On a real iPhone or iPad the error says to answer the dialog.
