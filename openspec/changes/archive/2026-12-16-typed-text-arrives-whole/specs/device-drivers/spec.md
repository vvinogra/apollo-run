## ADDED Requirements

### Requirement: Typed text arrives whole
On Android, an `input_text` action into an empty field SHALL leave the field holding the whole text, or fail. A long text SHALL NOT be typed key by key. When the field focused before typing holds only the start of the text afterwards, the driver SHALL set the whole text once; when that field declares a length limit and kept only the start, the action SHALL fail with how many of the characters it kept, and the message SHALL NOT contain the text.

#### Scenario: Long text
- **WHEN** the agent types a 109-character text into an empty field
- **THEN** the field holds all 109 characters

#### Scenario: Field limits the length
- **WHEN** the agent types 10 characters into an empty field that allows at most 6
- **THEN** the action fails saying the field kept only the first 6 of the 10 characters, and the field holds the first 6

#### Scenario: Focus moves on
- **WHEN** the field moves focus to the next field while the agent types (a code split over several boxes)
- **THEN** the driver does not check or change either field
