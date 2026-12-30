## Why

An audit of earlier typing and relaunch changes left cases where an action reported more than was so: a password typed twice passed, a text no field was seen to hold was answered like one that arrived, and a failure after two tries did not say that the field may hold the text twice. The prompts also sent the agent back to the app with `launch_app`, which restarts it.

## What Changes

- A password field that shows twice as many characters as were typed, after a second typing, fails the action. It is not set: the app may have acted on what arrived.
- Blind typing that passes without any field seen to hold the text notes that.
- A failure after two tries says that the field may hold the text twice.
- Prompts, tool descriptions and docs say that `launch_app` starts the app from scratch.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: adds what the Android driver does in these typing cases.

## Impact

Android driver and host. Nothing is typed or set that was not before.
