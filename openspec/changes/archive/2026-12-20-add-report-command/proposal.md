## Why
The report viewer could only be started with a `node -e` line from a built checkout. Anyone who installed apollo-run from npm had no way to open it, and the launch demo and quickstart both point people at it.

## What Changes
- New `apollo-run report [dir] [--port <n>]`: serves an artifacts dir (default `./artifacts`) with `serveReport`, prints the URL with its token, and serves until SIGINT or SIGTERM.
- A missing dir, a bad port, extra arguments or a server that fails to start exit 2 with a message.
- README, docs/how-it-works.md and the report-web README use the command instead of the `node -e` line.

## Impact
- `packages/cli` depends on `@apollo-run/report-web` (already bundled into the npm package through `@apollo-run/mcp`).
- Spec: report-web gains the command requirement.
