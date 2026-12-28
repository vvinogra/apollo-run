## Decisions

- `suiteName` is documented as the workspace folder name and is also the JUnit suite name, which CI systems key history on. It does not change; the suite gets its own field and JUnit properties.
- The compiler records each flow a test inlines (nested ones too) on the compiled test. The reports take the union over the run's tests, so a test skipped for its platform adds none.
- `flow` is the value of `flow:` that names the file; `name` and `description` are what the file says, as written (no `${...}` substitution). Secret values are masked like every other report text.
- In a shared folder nothing says which kind a file is. A flow has no key a test lacks, so flows are not swept there; a suite is told by its `tests:` key. `run` reads such files only when something names them, so nothing it runs goes unchecked: flows a test calls are still loaded.

## Alternatives

- Changing `suiteName` to the suite's name: needs a new `schemaVersion`.
- A per-test list of flows in `summary.json`: more bytes for the same information.
