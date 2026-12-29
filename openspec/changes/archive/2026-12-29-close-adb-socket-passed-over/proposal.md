## Why

With `-H` or `-P`, `adb` passes `ADB_SERVER_SOCKET` over, but apollo-run still reads it. A socket naming another computer plus `ANDROID_ADB_SERVER_PORT` (which apollo-run passes as `-P`) makes apollo-run treat the local server `adb` uses as remote: a capture makes no `adb forward` and warns, and `inject_image` is refused.

## What Changes

- apollo-run reads `ADB_SERVER_SOCKET` only where `adb` does: with neither `-H` nor `-P`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `network-capture`: which adb servers are on another computer.

## Impact

- `packages/devices`: `Adb.remoteServer`.
