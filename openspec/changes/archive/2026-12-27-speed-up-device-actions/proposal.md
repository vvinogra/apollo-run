## Why
One agent action takes about 7 to 15 s. After the planner call, most of it is device time: the host polls screenshots until two in a row hash the same (at least two captures over the wire and a 300 ms sleep), and a screen with a blinking text caret never hashes the same, so every action on a form waits out the whole 5 s cap. Then a separate observation takes the screenshot again and reads the hierarchy after another 500 ms idle wait. Typing starts a shell `input` process per call. Nothing records where the time goes, so none of this was visible.

## What Changes
- Agent and replayer emit a `timing` event per phase of an action (`plan`, `ground`, `validate`, `perform`, `settle`, `verify`); `settle` carries its wait, its polls and whether it hit the cap. The runner sums them per test (`TestResult.timings`), and the run summary (Markdown and `summary.json`) shows time per phase.
- New driver RPC `ObserveWhenStable` (capability `observe_when_stable`): the driver waits on the device until the UI sent no accessibility event for 200 ms and two frames in a row match, comparing 160 px greyscale thumbnails with a tolerance (a cell changed by more than 24 of 255 counts, up to 0.1% of cells, at least 4, may change: a caret, not a spinner), then returns the settled frame and the hierarchy in the same call, without the extra idle wait. The host uses it when the driver advertises it and falls back to polling on drivers without it (iOS for now) or on UNIMPLEMENTED.
- Android typing injects key events through UiAutomation instead of `input text`, and paste and delete use injected keys instead of `input keyevent`: no shell process per call, and no command line to escape.

## Impact
- `proto/apollo/driver.proto` (new RPC), `drivers/android` (StableObserver, typing), `drivers/ios` (UNIMPLEMENTED stub), `packages/devices` (base driver), `packages/agent` (timing events), `packages/runner` (replayer timing, `timings.ts`, reports).
- Specs: `device-drivers` (stable wait, typing), `ci-reporting` (time per phase).
