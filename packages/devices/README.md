# @apollo-run/devices

One `Driver` interface for Android and iOS, the adapters that implement it over
`proto/apollo/driver.proto`, device discovery, and a pool with per-device leases.
The agent imports only the types in `src/types.ts`; it never sees adb, simctl
or gRPC.

```ts
import { createDevicePool } from '@apollo-run/devices';

const pool = createDevicePool();
await pool.withDevice({ platform: 'android' }, async (driver) => {
  const obs = await driver.observe();              // screenshot + UiNode[] + foreground app
  await driver.perform({ type: 'tap', target: { x: 200, y: 400 } });
  const settled = await driver.waitForStable();    // { ...Observation, stable, waitedMs, polls }
  if (!settled.stable) console.warn('screen still animating after 5 s');
});
```

## Pieces

| File | What |
| --- | --- |
| `types.ts` | `Driver`, `DevicePool`, `DriverAction`, `UiNode`, `Observation`, `StableObservation`, errors with named causes |
| `core/base-driver.ts` | shared lifecycle, action mapping and observation for both platforms |
| `android/AndroidDriver.ts`, `android/adb.ts` | install APKs, `adb forward`, `am instrument`, adb-side actions |
| `ios/IosSimulatorDriver.ts`, `ios/simctl.ts` | install runner, `simctl launch`, simctl-side actions |
| `ios/IosDeviceDriver.ts`, `ios/devicectl.ts`, `ios/xctestrun.ts` | real iPhones and iPads: `xcodebuild test-without-building`, `iproxy`, `devicectl` (see docs/ios-real-devices.md) |
| `android/app-metadata.ts`, `ios/app-metadata.ts` | read an APK's manifest or an app's Info.plist before installing it (app id, minimum OS, device or simulator build) |
| `core/integrity.ts`, `core/pinned-checksums.ts` | helper install consent and SHA-256 checks |
| `core/push.ts`, `core/image.ts` | push notification payloads and image checks for environment actions |
| `grpc/client.ts` | gRPC client; the proto is loaded at runtime with `@grpc/proto-loader` (no generated TS) |
| `core/readiness.ts` | ready = a real hierarchy read, 60 s timeout (120 s on a real iOS device; `APOLLO_READINESS_TIMEOUT_MS` sets it), named cause that says to raise it; on an iOS simulator it counts from the runner running, and the launch has 5 min of its own |
| `core/stable.ts` | screenshot-hash polling, 300 ms poll, 5 s cap |
| `core/cleanup.ts` | cleanup stack run on success, failure, abort and SIGINT/SIGTERM |
| `core/capture.ts` | recorder/log processes with SIGINT stop and awaited file finalisation |
| `pool.ts` | `LocalDevicePool`, `DeviceLock` (O_EXCL lock files in `$TMPDIR/apollo-device-locks`) |
| `discovery.ts` | `adb devices -l` + getprop, `simctl list devices --json`, `devicectl list devices` |
| `default-pool.ts` | the pool the CLI and MCP server use, with driver factories per device kind |
| `testing/fakes.ts` | fake adb/simctl host, fake gRPC connection, fake signals |

## Behaviour worth knowing

- **Processes**: short commands go through `@apollo-run/security` `run()` with
  argument arrays; long-lived ones (instrumentation, scrcpy, logcat,
  `simctl io recordVideo`, `log stream`) through a `Spawner` that also refuses a
  shell. Arguments for `adb shell` are quoted for the device's `sh`, and app ids,
  locales and URLs are validated.
- **adb**: the one under `ANDROID_HOME` / `ANDROID_SDK_ROOT`, else on `PATH`, run by its full
  path; `scrcpy` is given it in `ADB`, and every `adb` process gets the `Adb`'s environment.
- **adb server**: `-H`/`-P` come from options or `ADB_SERVER_HOST` /
  `ANDROID_ADB_SERVER_PORT`, and `-s <serial>` is always passed. `adb` itself also reads
  `ADB_SERVER_SOCKET` (only when given no `-H` or `-P`) and `ANDROID_ADB_SERVER_ADDRESS`; a server
  that they or `-H` name on another computer is treated as remote (no host paths for it, no
  forwards for network capture); any way of writing this computer counts as this one, and so do its host
  name, its addresses and a Unix socket (`ADB_SERVER_SOCKET=localfilesystem:...`). The pool leases a
  remote server's device only when no other matching one can be leased. Discovery names such a server's computer on
  each device (`remoteAdbHost`), and `shownDevice` is how a listing tells of one. `scrcpy` is told
  what `-H` and `-P` say through `adb`'s own variables, so a recording asks the same server. The
  driver's port is reached on `127.0.0.1` and `scrcpy` gets no `--tunnel-host`, so neither works
  through a server on another computer, and their errors say so: connecting straight there would send
  the session token, typed text and the screen unencrypted. A server behind a tunnel counts as this
  computer: a driver that does not answer while the server lists its forward and nothing listens on
  the port here fails saying so. For telling a user of the devices, `list(signal, { checkTunnel:
  true })` finds that out before any driver starts and marks them `adbTunneled`: a `forward tcp:0`
  to a socket name of its own on one ready device, a connection to the port adb chose, and the
  forward's removal. A pool's own listings while it leases leave it out.
- **Ports**: one allocator per process; the same port is used on both sides of
  the forward, the forward is checked in `adb forward --list`, and only our own
  forward is removed (never `--remove-all`).
- **Readiness**: GetHierarchy must return a non-empty hierarchy. On failure the
  Android instrumentation is killed, both packages force-stopped, the test
  package cleared and its process awaited with `pidof` polling (no blind sleep),
  then started once more. The error names the cause:
  `grpc_unreachable`, `hierarchy_unavailable`, `process_exited`,
  `install_failed`, `aborted` or `timeout`.
- **Cleanup**: every resource (temp dir, port, forward, driver process, rpc
  channel, recording, log capture) is registered before it is created. Ctrl-C,
  an aborted `AbortSignal`, a setup failure and `dispose()` run the same stack. On Ctrl-C a driver
  that died is replaced where a restore needs it, while what needs no driver is released. A second
  signal (`SignalCleanup.hurry`) stops the replacement and, 1 s later, the wait for a driver that
  hangs, and what was not put back is said. What failed is printed, or, where the process goes on,
  reported by the `dispose()` that follows. After `hurry` a driver's runner and port forward get
  300 ms from SIGTERM to SIGKILL. A caller about to exit runs `SignalCleanup.killNow`, which kills
  every process the drivers still run (also recorders and log streams).
- **Screen recording** (`ScreenRecording` in `core/capture.ts`): the recorder
  is known as soon as its start is asked for, so `stopRecording` while the start
  is still settling waits for it, then stops it (never a no-op that leaves it
  running), and `startRecording` while a stop is still finishing waits for it
  before it launches the next recorder (`RecordingSlot`). `stopRecording` throws
  a `DriverActionError` when the recorder did not exit with code 0 on SIGINT (it
  exited with an error code or by the signal, needed SIGKILL, or had already
  ended on its own): the file may be cut short or unplayable, so a caller must
  not keep it. Dispose stops a recording without throwing. A clean stop
  reports `stopSentAt` (`RecordingStop`), when SIGINT was first sent: dispose
  or a signal's cleanup may have stopped the recorder before `stopRecording`
  was called, and the video ends then. A `startRecording` that waited for a
  stop launches nothing when another `stopRecording`, dispose or a signal came
  meanwhile. iOS simulators: `xcrun simctl io recordVideo` finishes its file
  and exits 0 on SIGINT (the macOS smoke test records and checks it).
- **Signals**: drivers register their cleanup with a `SignalCleanup`
  (`createDevicePool({ signals })`; default `sharedSignalCleanup()`, which exits
  the process after cleanup). The CLI passes one that never exits, so its own
  cancel finishes each test's artifacts before the process ends. When a process
  using the shared one exits, however it comes to, what its drivers still run is
  killed first; with a registry of your own, call its `killNow` before you exit.
- **Recovery**: if the driver dies, read-only calls (observe, screenshots) are
  retried once after a restart; state-changing actions are never replayed: they
  fail with "not replayed" after the restart. Restarts are
  counted in generations: a call that started before a completed restart and
  fails late does not restart the new driver again.
- **Device locks**: one lock file per device under the OS temp dir. A live
  owner with the same process start time always holds its lock, even when it is
  stopped (SIGSTOP, Ctrl-Z, sleep); the heartbeat only decides where start times
  are unavailable. Every heartbeat checks the lock still carries our token; if
  not, the lease signal (`DeviceLease.signal`, passed to drivers as
  `leaseSignal`) aborts with `DeviceLockLostError`, in-flight calls are
  cancelled, no restart happens and later calls fail.
- **Honest results**: driver `success: false` throws `DriverActionError`;
  `launch_app` checks the app reached the foreground; a missing
  screenshot throws instead of returning a placeholder.
- **Screenshot size**: `Observation.screenshot` is the whole screen at a size
  the driver chooses (Android 0.7 of the screen's pixels, iOS at most 1568
  pixels on the long edge), while `Observation.screen`, element bounds and taps
  are in screen units (pixels on Android, points on iOS). Map a position on the
  image per axis, `x * screen.width / imageWidth`; see `drivers/README.md`.
- **Reset**: `pool.release(driver, { reset: true })` (the runner asks for it when
  a driver call may still be running or the test stopped part-way) stops the driver first, then force-stops
  the apps the session launched and presses Home (iOS: `simctl terminate`). A
  failed reset rejects with `DeviceResetError` and quarantines the device: that
  pool never leases it again. So does an on-device driver that could not be
  confirmed stopped (Android instrumentation still running, a failed iOS
  `simctl terminate` of the runner: `DriverStopError`), since a stray call may
  still land; without a reset that is only a cleanup error. A device whose
  lease was lost is never touched.
- **Logs**: piped straight to a file; stop waits for the process to exit and
  the file stream to finish.

## Driver artifacts

See `drivers/README.md`. Set `APOLLO_ANDROID_DRIVER_APK`,
`APOLLO_ANDROID_TEST_APK` and `APOLLO_IOS_RUNNER_APP`, or build into the default
paths.

## Tests

`npm test -w @apollo-run/devices` runs unit tests with fakes (no device, no adb,
no network except a loopback gRPC server). The on-device smoke test runs when
`APOLLO_SMOKE_ANDROID=<serial>` or `APOLLO_SMOKE_IOS=<udid>` is set.
