## Why

`acquire_device` gives up after 180 s. The iOS simulator driver waits up to 300 s for `simctl` to launch its runner, and launches of 230 s were measured on CI, so through MCP a slow but working simulator ends in "no device was leased within 180 s". `APOLLO_READINESS_TIMEOUT_MS`, which a driver's error says to raise, cannot help past 180 s either.

## What Changes

- When `acquire_device` may lease an iOS simulator, it waits 480 s: its 180 s and the runner's launch wait.
- What `APOLLO_READINESS_TIMEOUT_MS` raises the readiness budget above 60 s is added to the limit on every platform.

## Impact

- `packages/mcp` (host sessions), one more export of `packages/devices`.
- A device locked by another process is waited for as long as the limit, so up to 480 s for an iOS simulator instead of 180 s.
