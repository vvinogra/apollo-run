## ADDED Requirements

### Requirement: iOS elements under the keyboard are not visible
The iOS driver SHALL mark an element of the app as not visible to the user when what of it is on the screen lies wholly inside the area the on-screen keyboard covers: the keyboard, and for a docked one everything below its top edge. The keyboard's own elements, anything whose on-screen part is only partly inside the area, and windows drawn above the keyboard SHALL stay visible.

#### Scenario: A button behind the keyboard
- **WHEN** a button sits at the bottom of the screen and the keyboard is up over it
- **THEN** `assert: visible` of the button fails and the agent's element list leaves it out

#### Scenario: Partly covered
- **WHEN** an element starts above the keyboard and reaches under it
- **THEN** it is visible

### Requirement: Typed text is checked on iOS
On iOS, after `input_text` into a focused text field the driver SHALL compare what the field holds with what it held before, and type lost or swapped characters once more in place of what arrived; a password field that held text fails instead. What the field does the same way twice SHALL stay. A field it cannot read, or one that moves the keyboard on, SHALL be left unchecked, as is a text with a tab or delete character, or with a line break in a one-line field.

#### Scenario: A key is lost in a field with text
- **WHEN** the agent types ` world` after `hello` and one character does not arrive
- **THEN** the field holds `hello world`

#### Scenario: The app formats the text
- **WHEN** the field adds or changes characters as they are typed
- **THEN** the driver leaves the field as the app made it

#### Scenario: Focus arrives late
- **WHEN** the field takes the keyboard shortly after the action starts
- **THEN** the driver waits for it and types all of the text

### Requirement: Typing again repeats nothing
On iOS the driver SHALL NOT type again what the app may have acted on. These SHALL fail without typing again: a field holding only part of what followed the last space or comma; a multi-line field where a text with a line break lost more than line breaks; and a field holding a start of the text, two words or more, that also ends it, unless after a line break. Otherwise a field holding only what followed a line break, space or comma SHALL be left alone. CR LF SHALL be typed as one line break.

#### Scenario: A composer sends on return
- **WHEN** the field sends the first line at the line break and holds the second
- **THEN** that line is sent once and the action succeeds

#### Scenario: A tag field takes the first tag
- **WHEN** a comma or a space turns what was typed so far into a tag
- **THEN** each tag is added once

#### Scenario: A tag field keeps the space after the last comma
- **WHEN** the text ends in a comma and a space and the field holds only the space
- **THEN** each tag is added once

#### Scenario: A tag field loses a key in the last tag
- **WHEN** the tags before it were taken and one character of the last does not arrive
- **THEN** no tag is added twice and the action fails

#### Scenario: A key is lost in a text with a line break
- **WHEN** the agent types two lines into a multi-line field and one letter does not arrive
- **THEN** the text is not typed again and the action fails with the counts

#### Scenario: Return ends editing
- **WHEN** the field takes the trailing line break as "done" and holds the rest
- **THEN** the action succeeds

### Requirement: iOS fails a text it could not get in
`input_text` on iOS SHALL fail when a length limit cut the text short, and when a password field, read only as a count of characters, then holds fewer than were typed. A field that reads empty or as before, and a text that is not checked, SHALL be left alone. The message SHALL carry counts and never the text.

#### Scenario: Field limits the length
- **WHEN** the agent types 10 characters into an empty field that allows at most 6
- **THEN** the action fails saying the field kept only the first 6 of the 10 characters

#### Scenario: A password field drops a character
- **WHEN** a password field takes 7 of the 8 characters typed, twice
- **THEN** the action fails with those counts

### Requirement: A quiet iOS call keeps its connection
The iOS runner SHALL accept the host's keepalive pings during a call, however long the call sends nothing.

#### Scenario: A call longer than half a minute
- **WHEN** a call to the runner takes 45 seconds
- **THEN** it returns its result and the connection stays open

### Requirement: A simulator recording is stopped only once it records
`startRecording` on an iOS simulator SHALL return once `simctl` says it records, waiting at most a few seconds for that. A stop that is not clean SHALL say how the recorder ended.

#### Scenario: A slow machine
- **WHEN** `simctl` takes several seconds to start recording and the recording is stopped at once
- **THEN** it is signalled only after it records, and the video is written

