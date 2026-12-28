---
'apollo-run': patch
---

More mistakes show up when tests load:

- A `flow:` call with `platform:` that keeps no step it can run is an error. A flow call that does nothing in a test, or a flow whose asserts are all left out on a platform, is a warning.
- `not_visible` with a role that no control has, on any platform or on one of the test's, is a warning.
- A `{secret.password` that is never closed is rejected like the closed one.
- A key of the user-level config that nothing reads (`limts:`) is an error in a run given `--models` too.

Warnings are printed by `list` and `run`, listed by MCP `list_tests` and in a run's reports, and change neither what runs nor the exit code.

A backslash before reference-like text now keeps it as written (`\${env.HOME}`, `\$vars.user`), where it was rejected before; a test that had a backslash right before a real reference loses it. `role:secure_text_field` also finds Android password fields.
