## Why

Five leftovers of the signal work. `apollo-run mcp serve` exits on its first SIGINT or SIGTERM as
soon as the held driver is released, even while a call is still winding down. A reader of
`apollo-run run`'s output that leaves without a signal (`| head -1`) crashes the run and leaves its
runner running. Since a handled signal kills no command, a hung `adb` or `simctl` command that has
no abort signal is waited for up to its time limit. `wait_for_condition` `gone` counts an empty
element list as a reading. A driver error can name "a second signal" after only one.

## What Changes

- The MCP server's drivers clean up on a signal without ending the process.
- A lost reader cancels the run as a first Ctrl-C does, instead of crashing it.
- Driver operations give the commands they wait on their abort signal; clearing the log before a
  capture gives up after 15 s.
- `gone` takes a screen with no element as no reading, as `not_visible` does.
- The messages of a hurried cleanup no longer count the signals.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `mcp-server`: a first signal lets the calls finish; an empty screen is no reading for `gone`.
- `cli-setup`: a lost reader cancels the run.
- `device-drivers`: a cancel ends the command an operation waits on.

## Impact

`packages/devices`, `packages/cli`, `packages/mcp`. `apollo-run run` whose output pipe closes now
exits 4 with reports, where it used to crash.
