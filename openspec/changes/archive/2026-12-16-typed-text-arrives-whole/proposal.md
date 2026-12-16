## Why
On Android, typing goes through `input text`, which sends the text key by key. In the AndroidWorld benchmark a recipe's long text arrived with only its first ~85 of ~160 characters, and nothing said so: the agent moved on and the task failed. A field that limits the length cuts the text the same silent way.

## What Changes
- Android: text over 40 characters goes into an empty field in one go with ACTION_SET_TEXT (no clipboard), and into a non-empty field by pasting (API 24+), instead of key by key.
- Android: after typing into an empty field, the field focused before typing is checked: a text whose end went missing is set whole; if the field declares a length limit and kept only the start, the action fails with how many characters it kept, so the agent can react. Counts only, never the text. Nothing is checked once focus moves on, or in password fields.
- Android: EnterText no longer logs the typed text, only its length.
- The sample app gets a field limited to 6 characters, and an on-device test covers both cases.

## Impact
- `drivers/android` (DeviceActions, ApolloActions), `drivers/android/sample`, device tests.
- Spec: `device-drivers`, new requirement "Typed text arrives whole".
