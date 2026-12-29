## Why

On a heavily loaded API 34 emulator, `input_text` of `qa@example.com` left `qa@qa@example.com` in the field and reported success. The driver judged the field while keys could still be on their way, so late keys were typed a second time, and it took any longer reading for the app's own formatting.

## What Changes

- Android waits for a field to stop changing before it judges what arrived.
- A field that holds keys of the text before or after the whole text is set to the text, or the action fails.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `device-drivers`: text that arrived twice is not a success.

## Impact

- `drivers/android` (`TypedText.kt`). A driver built from source has to be rebuilt.
- Typing into a field that formats what it gets, or typing a second time, takes a second or two longer.
