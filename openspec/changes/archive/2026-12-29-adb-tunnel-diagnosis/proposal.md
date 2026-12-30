## Why

An adb server reached through a tunnel (`ssh -L` of its port or socket) counts as this computer. The
port `adb forward` opens is on the server's computer, so the driver never answers, and the error said
only that the connection was refused.

## What Changes

- When a driver does not answer, and the server lists its forward while nothing listens on that port
  here, the error says the server is elsewhere and to run apollo-run where it runs.

## Capabilities

### Modified Capabilities

- `device-drivers`: the error of a driver that does not answer.

## Impact

`packages/devices`. No new connection to another computer.
