# Close the gaps the settle recheck found

## Why

appolo-n2y.51. Since the settle wait ends at its cap, the question "did anything come since the first
frame" is cut after 100 ms. It used to take as long as the last event came after that frame, and a
screen drawn late was drawn in that time: some timings now return the old screenshot with the new
elements as settled. A single reading of a changing screen takes longer than the second its caller
gives it. A second typing that lost two keys after the start of the first one is kept as it is.

## What Changes

- The quiet check gets what the cap leaves to answer, at least 100 ms.
- The last read of a screen that did not settle gets only what the cap leaves, with no minimum.
- After a second typing, a start of the text (two keys or more) followed by all of it but two keys is
  set to the text, unless the difference is only marks or a mere loss.
- The spec says when small updates keep a still screen from being reported as settled.

## Capabilities

### Modified Capabilities

- `device-drivers`

## Impact

`drivers/android` only; no protocol or host change. A driver built by hand must be rebuilt.
