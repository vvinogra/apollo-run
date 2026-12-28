## ADDED Requirements

### Requirement: iOS elements under the keyboard are not visible
The iOS driver SHALL mark an element of the app as not visible to the user when it lies wholly inside the area the on-screen keyboard covers: the keyboard, and for a docked one everything below its top edge. The keyboard's own elements, anything only partly inside the area, and windows drawn above the keyboard SHALL stay visible.

#### Scenario: A button behind the keyboard
- **WHEN** a button sits at the bottom of the screen and the keyboard is up over it
- **THEN** `assert: visible` of the button fails and the agent's element list leaves it out

#### Scenario: Partly covered
- **WHEN** an element starts above the keyboard and reaches under it
- **THEN** it is visible

### Requirement: Typed text is checked on iOS
On iOS, after `input_text` into a focused text field the driver SHALL compare what the field holds with what it held before, and type lost or swapped characters once more in place of what arrived. What the field does the same way twice SHALL stay. A field the driver cannot read, or one that moves the keyboard on, SHALL be left unchecked.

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
On iOS the driver SHALL NOT type again what the app already acted on: a text with a newline is never typed again, and a field that holds only what followed a newline, a space or a comma SHALL be left alone.

#### Scenario: A composer sends on return
- **WHEN** the field sends the first line at the newline and holds the second
- **THEN** that line is sent once and the action succeeds

#### Scenario: A tag field takes the first tag
- **WHEN** a comma or a space turns what was typed so far into a tag
- **THEN** each tag is added once

### Requirement: iOS fails a text it could not get in
`input_text` on iOS SHALL fail when a length limit cut the text short, and when a password field, read only as a count of characters, took only some of them. A field that reads empty or as before SHALL be left alone. The message SHALL carry counts and never the text.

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
