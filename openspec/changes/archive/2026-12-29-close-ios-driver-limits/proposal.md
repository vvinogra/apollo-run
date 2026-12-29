## Why

Known limits of the iOS driver, left by earlier changes. Some report success for work that did not happen or could not be checked: typing on a deep screen or past a tab is not looked at, a field that took nothing says nothing, a screen read only in part can pass `not_visible`, and a replaced runner on a real iPhone silently loses the simulated location. Others fail or leave a device held when they need not.

## What Changes

- Typed text is checked on screens too deep for XCTest, and up to the first tab, delete or one-line line break; a field that reads as before is said so.
- `back`, `pinch` and `hide_keyboard` work on those deep screens, from the tree read in pieces.
- A screen read only in part is marked so, and `not_visible` gives no verdict on it; where pieces cannot be read, the windows, keyboard and alert are read.
- A launch the caller gives up on is recovered; a missing Apple app on a real iPhone is said to be perhaps not installed.
- A real iPhone's simulated location is sent again to a replaced runner; release replaces a hung runner and starts none for a changed language alone.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: typed-text check, deep screens, launch recovery, runner restarts and restores on iOS.
- `assertions`: a part-read screen gives no `not_visible` verdict.

## Impact

`drivers/ios`, `packages/devices`, `packages/assertions`, `proto/apollo/driver.proto` (one added field).
