## Why

On shared CI Macs `stopRecording` of an iOS simulator failed two ways: SIGINT reached `simctl recordVideo` before it recorded, which ends it with nothing written, or it needed more than 5 s to write the video and was killed. And a driver that died or hung while release was restoring settings through it was not replaced, so those settings stayed changed.

## What Changes

- A recorder that has not said it records is not signalled until it does, for up to 20 s more, and has 30 s to write the video. A release still ends it within 5 s, and a test run waits 35 s for a stop.
- A driver lost under a restore is replaced and the restore made again. One failed replacement ends the attempts.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: stopping an iOS simulator recording; restores whose driver is lost.

## Impact

- `packages/devices`, `packages/runner`. No driver has to be rebuilt.
- A stop of a recording can take longer before it fails.
