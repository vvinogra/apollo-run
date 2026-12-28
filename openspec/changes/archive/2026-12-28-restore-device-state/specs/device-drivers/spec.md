# Spec Delta

## ADDED Requirements

### Requirement: Session settings are restored
A driver SHALL restore, when it is released, the appearance, language, rotation and app permissions its session changed, whether the test passed, failed or was interrupted. It SHALL NOT touch a setting the session did not change, or a device whose lease was lost. A setting that cannot be restored SHALL be reported as a release warning.

#### Scenario: Dark mode in one test
- **WHEN** a test switches the device to dark mode and passes
- **THEN** the appearance it had before the test is set again before the next test uses the device

#### Scenario: Language and rotation
- **WHEN** a test changes the language and rotates the device, then fails
- **THEN** the earlier languages and rotation are set again, and on iOS an app launched with the test's language is stopped

#### Scenario: Permission on Android
- **WHEN** a test grants a permission the app did not have
- **THEN** release returns it to its earlier state, granted or not and asked or never asked

#### Scenario: Permission on the iOS simulator
- **WHEN** a test grants or denies a permission
- **THEN** release resets it to not asked, since the simulator cannot report the earlier state

#### Scenario: Nothing changed
- **WHEN** a test changes no setting
- **THEN** release reads and writes none

### Requirement: iOS text clearing
On iOS, `input_text` with `clear` and `erase_text` without a count SHALL remove all text of the focused field, whatever its length and cursor position, and SHALL fail when they cannot confirm the field is empty. `input_text` with `clear` SHALL NOT type when clearing failed. A given `count` SHALL delete exactly that many characters before the cursor.

#### Scenario: Retype with clear
- **WHEN** a field holds `wrong@example.com` and the test types `right@example.com` with `clear`
- **THEN** the field holds `right@example.com`

#### Scenario: Long text
- **WHEN** `erase_text` without a count runs on a field with more than 100 characters
- **THEN** the field is empty

#### Scenario: No field has focus
- **WHEN** `erase_text` without a count runs while no field has the keyboard
- **THEN** the action fails and says so

### Requirement: iOS back navigation
On iOS, `back` SHALL tap only a navigation bar's back button, and SHALL fail without tapping anything when none is on screen.

#### Scenario: Pushed screen
- **WHEN** `back` runs on a screen pushed onto a navigation stack
- **THEN** the previous screen is shown

#### Scenario: Other button first in the bar
- **WHEN** the navigation bar's first button is Cancel, Menu or a button on the right, and there is no back button
- **THEN** nothing is tapped and the action fails

### Requirement: Deferred effects are reported
When a driver accepts an action that takes effect only later, the result given to the agent and to an MCP host SHALL say so.

#### Scenario: iOS language change
- **WHEN** `set_locale` runs on iOS while the app is running
- **THEN** the step history and the `act_on_device` result say the app shows the language once it is launched again
