## Why

`run` of `@apollo-run/security` killed every command under way on SIGINT, SIGTERM and SIGHUP, also when the application handled the signal. That included the `adb` and `simctl` commands the application ran to put device settings back.

## What Changes

- On a signal the application handles, `run` kills nothing. The application stops commands through their `AbortSignal`.
- With no listener of the application's, and at exit, every command is killed as before.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `security`: what a signal does to commands under way.

## Impact

`packages/security` (the process runner).
