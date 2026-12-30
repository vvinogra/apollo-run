## MODIFIED Requirements

### Requirement: Typed text arrives whole
On Android, `input_text` SHALL leave what the app makes of the whole text at the cursor or selection, or fail. A long text SHALL NOT be typed key by key into an empty field. A wrong order SHALL be set right. Missing characters SHALL be typed once more, unless the app may have acted on the text; those dropped twice stay out. If none arrives, it SHALL be typed again, then fail. A default put back by clearing SHALL be typed over. Text cut by a length limit SHALL fail with counts only.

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
- **THEN** the driver selects the default and types over it, so the field's key rules still apply

#### Scenario: Clearing puts a default back
- **WHEN** the agent types with `clear` into a field that fills itself with a default when emptied
- **THEN** the field holds only what was typed, and the action fails when the default cannot be selected and the text lands next to it

#### Scenario: Clearing leaves a prefix
- **WHEN** the agent types with `clear` into a field that puts a prefix back over the first keys typed over it
- **THEN** the field holds the prefix followed by the whole text, or the text alone when the text starts with the prefix

#### Scenario: The field takes the start of the text
- **WHEN** the field sends what stands before a line break, or makes a tag of what stands before a comma or a space, and holds only the rest
- **THEN** the driver does not type again

#### Scenario: A field drops characters of a text with a line break
- **WHEN** a field that filters or trims holds less than a text with a line break, which goes in in one go
- **THEN** the driver does not type again and leaves the field as the app made it

#### Scenario: A lost space or comma at the start
- **WHEN** what arrived lacks only spaces and commas at the start of the text, as ` world` typed after `hello` reads `world`
- **THEN** the driver types the text again

#### Scenario: A key is lost after a tag
- **WHEN** a tag field has made a tag of what stands before a comma or a space and a key typed after it is lost
- **THEN** the action fails with counts only, and nothing is typed again

#### Scenario: No field has focus
- **WHEN** no field has focus as the agent types, and text fields hold the text or part of it afterwards
- **THEN** what is new in them is judged together: keys out of order in one field are set right, and from API 26 the action fails when only part of the text is there, unless a line break or the field's own dropping of spaces, brackets, dashes, plus signs or commas explains it; a field that was not there before and holds half of the text or less is left alone

#### Scenario: No field has focus and nothing takes the text
- **WHEN** no field has focus as the agent types, no text field holds anything new and the screen looks as it did
- **THEN** the action fails with counts only

#### Scenario: No field has focus and the screen takes the keys
- **WHEN** no field has focus as the agent types, no text field holds anything new and the screen changes, as a game's or a terminal's does
- **THEN** the driver does not check the text

#### Scenario: No character arrives
- **WHEN** the field reads as before and reports no change of its text
- **THEN** the driver types once more, and the action fails when nothing arrives again

#### Scenario: The field takes the text and empties itself
- **WHEN** a code field submits and empties itself once it has all its characters
- **THEN** the driver does not type again

#### Scenario: A field that holds text
- **WHEN** a key is lost while typing into a field that already holds text
- **THEN** the driver puts the field back as it was and types again

#### Scenario: A password field
- **WHEN** a password field shows fewer characters than were typed into it
- **THEN** the driver types again, judging by their number, and fails when the field already held text

#### Scenario: The field cannot be cleared
- **WHEN** characters are missing and the field refuses to be emptied, or claims to be emptied and then set and changes nothing
- **THEN** the action fails with how many characters arrived

#### Scenario: The field ignores or cuts the set text
- **WHEN** the driver sets the text and the field says it did, but still reads as before or keeps only the start up to its limit
- **THEN** the action fails with counts only

#### Scenario: The field strips characters
- **WHEN** a key is lost in a field that removes spaces, so that the field reads the same once the whole text is set
- **THEN** the field is emptied and set again, and the action succeeds with the field's form of the text

#### Scenario: The app formats the text
- **WHEN** the field adds or changes characters as they are typed, as a phone number mask does
- **THEN** the driver leaves the field as the app made it

#### Scenario: Field limits the length
- **WHEN** the agent types 10 characters into an empty field that allows at most 6
- **THEN** the action fails saying the field kept only the first 6 of the 10 characters, and the field holds the first 6

#### Scenario: Focus moves on
- **WHEN** the field moves focus to the next field while the agent types (a code split over several boxes)
- **THEN** the driver does not check or change either field

### Requirement: A mocked location and added images are removed
When an Android session is released, the driver SHALL remove the mock location provider it added, put the mock location app-op back to what it was before the session set a location, delete the gallery images the session pushed, and put the default image back on an emulator camera the session showed an image to. A session that sets no location SHALL NOT change the app-op. A cleanup that fails SHALL be reported as a release warning. Nothing is restored after a lost lease.

#### Scenario: Location in one test
- **WHEN** a test sets a location and the session is released
- **THEN** the next test on the device does not see the mocked location

#### Scenario: Gallery image in one test
- **WHEN** a test adds an image to the gallery and the session is released
- **THEN** the image is neither in the media library nor on storage

#### Scenario: Camera image in one test
- **WHEN** a test shows an image to the emulator camera and the session is released
- **THEN** the camera shows its default image again

#### Scenario: A phone that refuses appops set
- **WHEN** `appops set` is refused, so a location step fails, and the session is released
- **THEN** the release reports no failure

#### Scenario: The driver died before release
- **WHEN** an Android test sets a location and the on-device driver dies before the session is released
- **THEN** the driver is started again and removes the mock location provider
