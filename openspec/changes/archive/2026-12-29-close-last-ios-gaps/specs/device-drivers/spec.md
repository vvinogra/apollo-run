## MODIFIED Requirements

### Requirement: iOS text clearing
On iOS, `input_text` with `clear` and `erase_text` without a count SHALL remove all text of the focused field, whatever its length and cursor position, and SHALL fail when they cannot confirm the field is empty; the empty line a web editor keeps is empty. `input_text` with `clear` SHALL NOT type when clearing failed. A given `count` SHALL delete exactly that many characters before the cursor.

#### Scenario: Retype with clear
- **WHEN** a field holds `wrong@example.com` and the test types `right@example.com` with `clear`
- **THEN** the field holds `right@example.com`

#### Scenario: Long text
- **WHEN** `erase_text` without a count runs on a field with more than 100 characters
- **THEN** the field is empty

#### Scenario: No field has focus
- **WHEN** `erase_text` without a count runs while no field has the keyboard
- **THEN** the action fails and says so

#### Scenario: A web editor
- **WHEN** `erase_text` without a count runs on a `contenteditable` editor, which then reads one line break
- **THEN** the action succeeds

## ADDED Requirements

### Requirement: iOS text needs a field
On iOS, `input_text` with text, and `erase_text` with a count, SHALL fail and say so where the driver is certain that no field has the keyboard.

#### Scenario: Typing with nothing focused
- **WHEN** the agent types while no field has the keyboard
- **THEN** the action fails and asks for a tap on the field

### Requirement: The iOS runner starts on an iPad simulator
The iOS simulator runner SHALL be built with a launch screen, without which XCTest cannot put it in the background on an iPad. Where XCTest cannot, the start SHALL fail and say that erasing the simulator clears what iPadOS remembered of an older runner.

#### Scenario: A new iPad simulator
- **WHEN** a session starts on an iPad simulator that never ran the runner
- **THEN** the driver starts

#### Scenario: An iPad simulator that ran an older runner
- **WHEN** XCTest reports it could not background the runner
- **THEN** the error says how to erase the simulator
