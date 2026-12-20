## Why
A review of the CLI against clig.dev and 12 Factor CLI Apps found that its help and its errors get in the way. `apollo-run rnu` prints the whole 7.6 KB usage after the error, an unknown flag prints node's own `parseArgs` text (`Unknown option '--bogus'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "--bogus"`), `apollo-run run --help` prints the global page, `apollo-run help run` ignores `run`, some messages still start with `apollo:`, and `apollo-run --version` takes about 0.33 s because the entry loads the runner and the device drivers before it looks at the arguments.

## What Changes
- **Unknown command**: one line that names it, with `Did you mean "run"?` when a command is within a small edit distance, then `Run "apollo-run --help" for the commands.` Exit 2. The usage is no longer printed.
- **Unknown or malformed flag, every command**: one line (`apollo-run run: unknown option "--platfrom". Did you mean "--platform"?`), then `Run "apollo-run <command> --help" for usage.` A missing value, a value on a flag that takes none and an unexpected argument get their own line. node's `parseArgs` text never reaches the user. Commands that printed their whole usage after such an error (`init`, `doctor`, `list`, `devices`, `report`) print these two lines instead.
- **One prefix**: every message starts with `apollo-run` or `apollo-run <command>:`. The `apollo:` prefixes are gone (unknown command, the two Ctrl-C notices, the unexpected-error handler, which now also names where to report the bug). **BREAKING** for anything that matched `apollo: cancelling the run` or `apollo: exiting now` on stderr.
- **Help**:
  - `apollo-run --help` is short (about 2.3 KB, was 7.6 KB): what the tool is, the commands, three examples, how to get a command's help, the help topics, the public environment variables in a few lines, the docs link and the issues link. `apollo-run` with no arguments prints the same to stderr and exits 2.
  - Every command and `mcp` subcommand has its own page with an Examples section: `apollo-run <command> --help`, `-h` or `--help` anywhere after the command (it wins over any other argument), and `apollo-run help <command>` (`help mcp install` too). `run --help` is a page for `run` only: usage, the flags in groups, six examples, the environment variables and the exit codes.
  - The long explanations that were in the global help (replay cache, app install, opt-ins, device reset, video, Ctrl-C) are help topics: `apollo-run help cache|install|allow|reset|video|signals`, plus `exit-codes` and `environment`. docs/how-it-works.md names them and gains the Ctrl-C behaviour it lacked.
- **`-V`** prints the version, next to `--version`, `version` and `-v`.
- **No workspace**: the error says to run `apollo-run init` in the project root.
- **Startup**: the entry imports only node's own modules, the help pages and the argument parser. Each command loads what it needs after its flags are checked. `--version`, `--help` and a mistyped command or flag take as long as starting node (about 0.12 s, was 0.33 s).

## Out of scope
- New `run` flags (`--json`, `--dry-run`, `--last-failed`, `--debug`) and progress output: other changes.
- What `run` writes on a config error (the runner).
- Shell completion and man pages.
- The single-file npm bundle: it still loads every third-party package at start, because a one-file bundle hoists their imports. That needs code splitting in `scripts/pack-npm.mjs`.

## Impact
- Code: `packages/cli` (new `help.ts`, `args.ts`, `run-command.ts`, `run-flags.ts`, `pool.ts`; `main.ts` is now only the dispatcher), one message in `packages/spec`.
- `@apollo-run/cli` exports: `parseRunArgs`, `RunOptions`, `EXIT_INTERRUPTED` and `MAX_SHARDS` come from `run-command.js` (still re-exported by the package index); `CliDeps.createPool` is optional.
- Spec: `cli-setup` gains the help, usage-error, prefix, version, no-workspace and startup requirements.
- Docs: README, docs/how-it-works.md, packages/cli/README.md, the npm README.
