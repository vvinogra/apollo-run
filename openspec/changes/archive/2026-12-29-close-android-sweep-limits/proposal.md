## Why

Three Android limits left by the audit changes could end in a wrong result: a mocked location stayed on the device when the driver died before release, a tag made at a space could be added twice, and `input_text` with no field focused could pass although the text went nowhere or only partly arrived.

## What Changes

- Release starts the Android driver again when it has a mocked location to remove.
- A tag field that made a tag at a space and then lost a key fails instead of being typed into again.
- With no field focused, what is new in every text field is judged together, and typing that reaches no field on a screen that does not change fails.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: typed text with no field focused, tags at spaces, and the mocked location after a dead driver.

## Impact

- `packages/devices` (`AndroidDriver.ts`) and `drivers/android`. A driver built from source has to be rebuilt.
- A plain field that loses its whole first word and more now fails instead of being repaired.
