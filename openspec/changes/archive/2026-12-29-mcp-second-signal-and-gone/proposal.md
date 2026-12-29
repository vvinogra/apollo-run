## Why

A second signal to `apollo-run mcp serve` ended the process at once. A host that closes stdin and then
sends SIGTERM, or sends SIGINT and then SIGTERM, cut off the release of its devices: settings stayed
changed, port forwards stayed and the on-device driver app kept running.

`wait_for_condition` with `gone` matched on the first reading without the element, so a list caught
while it reloads counted as gone. The YAML `not_visible` assertion already takes two readings.

## What Changes

- A signal that comes during the shutdown hurries it: the devices are released at once and the server
  exits once they are, or after 2 s. The signal after that exits at once. A repeated SIGHUP counts as
  neither.
- A `gone` wait matches only when two complete readings in a row, at least one poll apart, lack the
  element.

## Capabilities

### Modified Capabilities

- `mcp-server`: what a signal during the shutdown does; what `gone` takes.

## Impact

`packages/mcp` (stdio shutdown, run service, host wait). A wait for an element that is already gone
takes about half a second longer.
