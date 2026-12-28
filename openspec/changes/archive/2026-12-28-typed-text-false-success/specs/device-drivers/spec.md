## MODIFIED Requirements

### Requirement: Typed text arrives whole
On Android, an `input_text` action into an empty field SHALL leave in it what the app makes of the whole text, or fail. A long text SHALL NOT be typed key by key. A wrong order SHALL be put right by setting the text once. Missing characters SHALL be typed once more; those a field drops both times are its rule and stay out. A field that does not stay empty SHALL be set. One cut off by its declared length limit SHALL fail with how many characters it kept, without the text.

#### Scenario: Long text
- **WHEN** the agent types a 109-character text into an empty field
- **THEN** the field holds all 109 characters

#### Scenario: A key is lost
- **WHEN** the second key typed into an empty field does not arrive, so that `qa@example.com` reads `q@example.com`
- **THEN** the field holds `qa@example.com`

#### Scenario: The field refuses a character
- **WHEN** the agent types `qa@example.com` into an empty field that refuses every typed `a`
- **THEN** the field holds `q@exmple.com` and the text is not set past the field's rule

#### Scenario: Emptying the field moves focus
- **WHEN** characters are missing and the field moves focus away when it is emptied to type again
- **THEN** the action fails, and nothing is typed into the other field

#### Scenario: Emptying the field puts a value back
- **WHEN** characters are missing and the field fills itself with a default when emptied to type again
- **THEN** the driver sets the whole text and types nothing on top of the default

#### Scenario: The field cannot be cleared
- **WHEN** characters are missing and the field refuses to be emptied, or claims to be emptied and then set and changes nothing
- **THEN** the action fails with how many characters arrived

#### Scenario: The field ignores or cuts the set text
- **WHEN** the driver sets the text and the field says it did, but still reads as before or keeps only the start up to its limit
- **THEN** the action fails with counts only

#### Scenario: The app formats the text
- **WHEN** the field adds or changes characters as they are typed, as a phone number mask does
- **THEN** the driver leaves the field as the app made it

#### Scenario: Field limits the length
- **WHEN** the agent types 10 characters into an empty field that allows at most 6
- **THEN** the action fails saying the field kept only the first 6 of the 10 characters, and the field holds the first 6

#### Scenario: Focus moves on
- **WHEN** the field moves focus to the next field while the agent types (a code split over several boxes)
- **THEN** the driver does not check or change either field
