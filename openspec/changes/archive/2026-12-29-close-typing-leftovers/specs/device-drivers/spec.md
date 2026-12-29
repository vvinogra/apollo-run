## ADDED Requirements

### Requirement: A password typed twice is not a success
On Android, when `input_text` typed into a password field a second time and it then shows twice as many characters as were typed, the action SHALL fail with counts only and SHALL NOT write to the field again.

#### Scenario: The first try arrives after all
- **WHEN** the first try into a password field arrives along with the second one
- **THEN** the action fails with counts only, and the text is not set

#### Scenario: A password field that formats its value
- **WHEN** it shows more characters than were typed, but not twice as many
- **THEN** the field is left alone

### Requirement: A failure after two tries says the field may hold the text twice
On Android, when `input_text` typed a text a second time and the field still shows no change, the error SHALL say that it was typed twice and may be there twice.

#### Scenario: A field that draws its own text
- **WHEN** neither try changes what the field reads
- **THEN** the error tells to look at the field before typing again

### Requirement: Blind typing that no field was seen to hold says so
On Android, when `input_text` started with no field focused and passes without a field seen to hold the text, the action SHALL note that. The note SHALL NOT mark the action unseen, so a replay counts it.

#### Scenario: A screen that takes the keys itself
- **WHEN** the screen changes and no field holds anything new, as in a game
- **THEN** the action succeeds with the note

#### Scenario: A field holds the text
- **WHEN** a field that took focus holds the whole text
- **THEN** the action has no note
