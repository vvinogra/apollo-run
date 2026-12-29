## Why

A recheck of the iOS driver left three gaps (appolo-n2y.55):

- Typing was refused into a field the app hides (hidden, clear or of no size) when no keyboard was up, as with keys of the app's own or a connected hardware keyboard. XCTest does not see such a field, although the keys reach it.
- With the default readiness budget, a start on an iPad simulator that XCTest could not serve never said how to erase it: each attempt ended before XCTest gave up.
- A test run and `record_screen` gave up on a recording stop before the driver did.

## What Changes

- `input_text`, a counted `erase_text` and the Return and Delete keys are refused only where a text field is on screen and nothing has the keyboard. With no field to tap they are sent, and the action notes that nothing was seen to take them.
- The first start attempt on a simulator lasts long enough to hear XCTest give up, and what it said is in the final error.
- A test run and `record_screen` wait 55 s for a stop.

## Impact

- Affected specs: `device-drivers`
- Affected code: the iOS runner, `packages/devices`, `packages/runner`, `packages/mcp`
