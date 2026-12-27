# Tasks

Bead: `appolo-n2y.3`

## 1. Restore what a session changed

- [x] 1.1 Restore appearance, language, rotation and permissions on release (Android and iOS simulator), skipped on a lost lease
- [x] 1.2 Undo a simulated location and a new biometric enrollment on the iOS simulator
- [x] 1.3 Accept a list of languages in the Android driver's `SetLocale`
- [x] 1.4 Tests with the fake host and RPC; check on an Android emulator and an iOS simulator

## 2. iOS driver actions

- [x] 2.1 Clear the whole focused field for `input_text clear` and `erase_text` without a count
- [x] 2.2 `back` taps only a navigation bar back button
- [x] 2.3 Tests of the Swift sources; check both on a simulator

## 3. Results and names

- [x] 3.1 `perform` returns a note; the agent history and `act_on_device` show it
- [x] 3.2 Portable permission names and the error for unsupported ones
- [x] 3.3 Tests for the note and the names

## 4. Ship

- [x] 4.1 Docs, `drivers/README.md`, changeset
