## ADDED Requirements

### Requirement: A password typed twice is not a success
On Android, when `input_text` typed into a password field a second time and it then shows more characters than were to be there, the driver SHALL set the text. Where the field held characters before, the action SHALL fail with counts only.

#### Scenario: The first try arrives after all
- **WHEN** the first try into an empty password field arrives along with the second one
- **THEN** the field holds the text once

#### Scenario: The password field held characters
- **WHEN** the same happens in a password field that already held characters
- **THEN** the action fails with counts only

### Requirement: A failure after two tries says the field may hold the text twice
On Android, when `input_text` typed a text a second time and the field still shows no change, the error SHALL say that it was typed twice and may be there twice.

#### Scenario: A field that draws its own text
- **WHEN** neither try changes what the field reads
- **THEN** the error tells to look at the field before typing again

### Requirement: Keys lost in blind typing before API 26
Below API 26, when `input_text` started with no field focused, the action SHALL fail with counts only where a field's whole reading is the text with characters missing and more than half of it, apart from what formats a number.

#### Scenario: A hinted field loses a key
- **WHEN** a field that showed a hint reads the text but for one character
- **THEN** the action fails

### Requirement: Blind typing that no field was seen to hold says so
On Android, when `input_text` started with no field focused and passes without a field seen to hold the text, the action SHALL note that. The note SHALL NOT mark the action unseen, so a replay counts it.

#### Scenario: A screen that takes the keys itself
- **WHEN** the screen changes and no field holds anything new, as in a game
- **THEN** the action succeeds with the note

#### Scenario: A field holds the text
- **WHEN** a field that took focus holds the whole text
- **THEN** the action has no note
