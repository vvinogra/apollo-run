## Why

Judging typing with no field focused across all text fields left three wrong results: an untouched saved password counted as the typed text, a password whose content the keys replaced passed with a lost key, and an amount or time field that fills from the right failed although all keys arrived.

## What Changes

- A password field that shows as many dots as before counts as typed into only when it has the focus; one that shows fewer holds only new ones.
- A field that takes digits at its end and formats them holds a typed number when its digits do.
- A second typing that follows the start of a late first one, and lost a key, is set right.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: typed text on Android, in password fields, in fields that fill from the right, and after a second typing.

## Impact

- `drivers/android`. A driver built from source has to be rebuilt.
- A focused password field that keeps a shorter saved password and takes nothing now fails on Android 8.0 and up.
