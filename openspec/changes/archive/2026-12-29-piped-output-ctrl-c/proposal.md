## Why

Ctrl-C on `apollo-run run | tee log` ends `tee` too. The run's next write then failed with `EPIPE`, which ended the process before its devices were released.

## What Changes

- After a signal that stops a run, a write that fails because the pipe's reader is gone no longer ends the run.
- Without such a signal a broken pipe ends the command as before.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `cli-setup`: what a lost pipe does to a stopping run.

## Impact

`packages/cli` (the run command).
