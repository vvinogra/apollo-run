## Context

#156 and #164 made loading refuse near misses of a reference and bad selectors. What is left passes in
silence or cannot be written at all.

## Decisions

- **Dead flow calls.** A `platform:` call that keeps no runnable step is an error: the author wrote a
  limit that can never do anything. A call without `platform:` may still be emptied by the steps
  inside a shared flow ("Flow shared between platforms"), so that is a warning, as is a flow whose
  asserts are all left out on a platform. A flow with an assert for each platform stays quiet.
- **Warnings are data on the compiled test** (`CompiledTest.warnings`), so `list`, `run`, the reports
  and MCP `list_tests` show the same ones. In a run they are problems marked `warning`, added after
  everything that can stop the run: they never change what runs or the exit code.
- **Escape: a backslash, consumed only where it is needed.** Before text that would be refused or
  substituted it is removed; anywhere else it stays, so existing text does not change. `$$` is taken
  (a dollar before a value). `${secrets.x}` and `${memory.x}` are filled in while the run goes,
  wherever they appear, so an escaped one is refused. An escape cannot form a reference with the text
  before it (`$\{secrets.x}`): that is refused like any joined reference. A `description` is left as
  written.
- **Roles are warnings, only under `not_visible`.** A wrong role under any other assert fails at run
  time; only `not_visible` passes. An unknown name may be a custom Android view, so it cannot be an
  error.
- **Android password fields** keep the role `text_field` and are also found by
  `role:secure_text_field`. Renaming their role would break existing `role:text_field` selectors.
- **User config.** Without `models:`, the file is read as a models config, whose loader rejects
  unknown keys; `--models` skips that loader, so `loadUserLimits` rejects the same keys then.

## Risks / Trade-offs

- [A test that had a literal backslash before a real reference loses it] → before a real reference a
  backslash is an escape only where a word starts, so `DOMAIN\${variables.user}` and Windows paths
  keep it and are filled in. The changeset says where it counts.
- [A custom Android view under `not_visible` warns every time] → a warning only; `id:` avoids it.
