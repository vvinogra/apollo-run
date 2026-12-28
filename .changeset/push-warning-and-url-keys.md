---
'apollo-run': patch
---

- The warning about a `push` without `android_action` says that the step fails on Android when it carries `data` or a title or body starting with `-`, instead of saying it passes.
- A provider error no longer quotes the query values of a model base URL (`?key=...`) in terminal output, events or reports. A token written into the URL's path is still shown by `--debug`: put keys in `api_key_env` or `headers_env`.
