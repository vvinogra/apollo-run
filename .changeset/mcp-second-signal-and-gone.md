---
'apollo-run': patch
---

`apollo-run mcp serve`: a signal that comes while the server shuts down (SIGTERM after stdin closed, or after SIGINT) no longer exits at once and leaves device settings changed. The devices are released at once and the server exits within 2 seconds; the signal after that exits at once. `wait_for_condition` with `gone` now matches only when two readings in a row lack the element, so a list caught while it reloads no longer counts as gone.
