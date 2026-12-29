## Why

The MCP server's process can exit (a shutdown out of time, a second signal, a closed connection) while a runner, port forward, screen recorder or log stream of its runs still runs. It was then left running.

## What Changes

- Such a process is killed before the server exits, however the exit comes about.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `mcp-server`: an exiting server leaves no driver process running.

## Impact

`packages/devices` (the shared signal registry, which the server's drivers use).
