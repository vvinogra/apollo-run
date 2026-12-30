## Why

Ctrl-C in a terminal, and closing one, signal every process of the job. That ended the processes a driver keeps running, so language, permissions and rotation could stay changed on a device (appolo-n2y.83). An Android driver that lost its instrumentation still answered and reported success. The driver's UiAutomation could also undo the rotation restore as it stopped (appolo-n2y.84).

## What Changes

- The processes a driver keeps running are started outside the terminal's process group. They still do not outlive the run.
- An Android driver whose instrumentation exited, or whose UiAutomation connection is dead, is replaced before the restores. A permission change that cannot be read back fails.
- Android rotation is put back again once the driver stopped, and read back.
- An exit that does not wait for a release prints what was not restored, and that the driver may still be running.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: restores survive a terminal signal and a dead driver.
- `security`: SIGQUIT is passed on to the commands under way like the other stop signals.

## Impact

`packages/devices`, `packages/security`, `packages/cli`, `packages/mcp`, `drivers/android`.
