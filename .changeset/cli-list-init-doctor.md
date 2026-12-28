---
'apollo-run': patch
---

`apollo-run list` now previews and checks what `run` does: it takes `--suite` and `--exclude-tag`, resolves `--env <file>` from the current folder, rejects an empty flag value, reports two files with one test id, and no longer fails on a broken test the selection leaves out. Without a selection it also checks the suite, flow and env files (in a folder shared between kinds of files, flows and env files are not checked on their own), and shows each suite's name and description (`suiteDetails` in `--json`).

A flag that takes one value may now be given only once: a second one used to replace the first silently, and is now a usage error. `-qh` and `-hq` show the help instead of running. `run --allow` warns for the names only the MCP server's host mode reads.

`init` no longer asks for an app id it would not write, and its next steps match the files that are there. `doctor` checks the `limits:` and `allow:` of the user config.
