---
'apollo-run': patch
---

More mistakes show up when tests load:

- A `flow:` call with `platform:` that keeps no step it can run is an error. A flow call that does nothing in a test, or a flow whose asserts are all left out on a platform, is a warning.
- `not_visible` with a role that no control has, on any platform or on one of the test's, is a warning.
- A `{secret.password` that is never closed is rejected like the closed one.
- A key of the user-level config that nothing reads (`limts:`) is an error in a run given `--models` too.

Warnings are printed by `list` and `run`, listed by MCP `list_tests` and in a run's reports (code `load_warning` in `run --json`), and change neither what runs nor the exit code.

A backslash before reference-like text now keeps it as written (`\${env.HOME}`, `\$vars.user`), where it was rejected before. Before a real `${variables.x}` or `${params.x}` that holds only where a word starts (the start of the text, or after a space, a quote or backtick, an opening bracket or `=`), and a test with such a backslash there now types the reference itself. Inside a word (`DOMAIN\${variables.user}`, a Windows path) the backslash stays and the value is filled in, as before. `role:secure_text_field` also finds Android password fields.

Also: a test can no longer pass with every step left out (flow limits that contradict each other are a load error; devices that leave nothing to run make the test an error), a secret used only by a step that never runs is not required, a value remembered on both platforms of one role can be used by another, and `role:text_view` no longer finds an iOS label (`role:text` still does).

A reference in place of a name (`{secrets.${memory.a}}`, `$secrets.${memory.a}`) is now rejected, and no part of a name is suggested for one built around another reference.
