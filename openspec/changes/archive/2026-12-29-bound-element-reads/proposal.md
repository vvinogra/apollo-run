# Bound the wait before an element read

## Why

On a screen that is never idle, an Android observation and `GetHierarchy` took about 11 s each
(appolo-n2y.46): the window roots are read through `UiDevice.getWindowRoots`, which first waits up to
10 s for a quiet screen. Only a setting for the whole process shortens that wait, and the settle wait
set it around its own reads, so two settle waits at once could get each other's limit.

## What Changes

- The driver waits for a quiet screen itself, with a limit per call, and lists the window roots
  without UiDevice's own wait.
- A plain read waits up to 2 s. A settle wait keeps its limit: what the cap leaves, at least 500 ms.
- Nothing in the driver sets the process-wide limit any more.

## Capabilities

### Modified Capabilities

- `device-drivers`

## Impact

`drivers/android` only; no protocol or host change. A driver built by hand must be rebuilt.
