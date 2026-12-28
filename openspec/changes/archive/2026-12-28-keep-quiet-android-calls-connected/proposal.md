## Why

The host pings the on-device driver every 10 s while a call runs. The Android driver's gRPC server kept grpc-java's default, one ping in 5 minutes, so a call that sent nothing for about half a minute was cut with `RESOURCE_EXHAUSTED` (reproduced on an API 34 emulator: a 45 s call failed after 29 s).

## What Changes

- The Android driver's server accepts the host's keepalive pings, so a long quiet call keeps its connection.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: a quiet Android call keeps its connection.

## Impact

- `drivers/android` (`GrpcDriverServer.kt`). A driver built from source has to be rebuilt.
