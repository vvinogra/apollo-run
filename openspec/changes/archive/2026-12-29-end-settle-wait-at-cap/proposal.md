# End the Android settle wait at its cap

## Why

On the CI emulator a settle wait with a 45 s cap took 61 s and 94 s (appolo-n2y.42). Two waits inside
it did not obey the cap:

- The check "no accessibility event since the first frame?" asks `UiAutomation.waitForIdle` for an idle
  time as long as that is ago, with a 10 ms timeout. `waitForIdle` looks at its timeout only between
  sleeps, and each sleep lasts the idle time still missing. When events had arrived, the check slept for
  as long as they had gone on after the first frame: 37 s in one call with two frames 40 s apart.
- Every tree read goes through `UiDevice.getWindowRoots`, which first waits up to 10 s for a quiet
  screen. On a screen that never goes quiet, a wait with a 5 s cap took 21 s.

## What Changes

- The driver gives up on the quiet check after 100 ms and takes that as "not quiet".
- Each tree read inside a settle wait waits for a quiet screen no longer than the cap leaves, and
  never less than half a second, so that a screen drawn late is not taken for settled.

## Capabilities

### Modified Capabilities

- `device-drivers`

## Impact

`drivers/android` only; no protocol or host change. A driver built by hand must be rebuilt.
