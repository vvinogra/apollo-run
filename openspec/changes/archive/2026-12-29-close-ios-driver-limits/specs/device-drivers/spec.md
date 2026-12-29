## MODIFIED Requirements

### Requirement: Session settings are restored
A driver SHALL restore, when it is released, the appearance, language, rotation and app permissions its session changed, whether the test passed, failed or was interrupted. It SHALL NOT touch a setting the session did not change, or a device whose lease was lost. A setting that cannot be restored SHALL be reported as a release warning. On iOS, a runner that no longer answers at release SHALL be replaced when restores need it, and a changed language with no app launched in it SHALL start none.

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

#### Scenario: A hung runner at release
- **WHEN** the runner stopped answering and the session had changed the appearance
- **THEN** release starts another and restores the appearance

#### Scenario: A language changed and no app launched
- **WHEN** a real iPhone's session changed the language, launched nothing and its runner died
- **THEN** release starts no runner

### Requirement: Typed text is checked on iOS
On iOS, after `input_text` into a focused text field the driver SHALL compare what the field holds with what it held before, and type lost or swapped characters once more in place of what arrived; a password field that held text fails instead. What the field does the same way twice SHALL stay. A field it cannot read, or one that moves the keyboard on, SHALL be left unchecked.

#### Scenario: A key is lost in a field with text
- **WHEN** the agent types ` world` after `hello` and one character does not arrive
- **THEN** the field holds `hello world`

#### Scenario: The app formats the text
- **WHEN** the field adds or changes characters as they are typed
- **THEN** the driver leaves the field as the app made it

#### Scenario: Focus arrives late
- **WHEN** the field takes the keyboard shortly after the action starts
- **THEN** the driver waits for it and types all of the text

### Requirement: iOS fails a text it could not get in
`input_text` on iOS SHALL fail when a length limit cut the text short, and when a password field, read only as a count of characters, then holds fewer than were typed. A field that reads empty or as before, and a text that is not checked, SHALL be left alone, and the result of one that reads as before SHALL say so. The message SHALL carry counts and never the text.

#### Scenario: Field limits the length
- **WHEN** the agent types 10 characters into an empty field that allows at most 6
- **THEN** the action fails saying the field kept only the first 6 of the 10 characters

#### Scenario: A password field drops a character
- **WHEN** a password field takes 7 of the 8 characters typed, twice
- **THEN** the action fails with those counts

#### Scenario: Nothing arrives
- **WHEN** the field reads after typing as it did before
- **THEN** the action succeeds with a note saying so, and nothing is typed again

### Requirement: Deep iOS screens are read
The iOS driver SHALL read a view tree that XCTest cannot take in one snapshot in pieces, with each element's parent, attributes and bounds as a shallower screen would give them. It reads at most 200 pieces after the first; past that, or where a piece cannot be read, the tree ends there and the observation SHALL be marked as holding only part of the screen. Where no piece can be read, it SHALL give the windows, keyboard and alert that one read each holds, marked the same way.

#### Scenario: A screen 70 views deep
- **WHEN** the app's content sits under 70 nested views
- **THEN** the hierarchy holds the content, and `assert: visible` of a field on it passes

#### Scenario: More branches than are read
- **WHEN** a deep screen needs more than 200 further reads
- **THEN** the observation holds what was read and says it is only part of the screen

### Requirement: An iOS action that XCTest cannot do leaves the runner up
The iOS driver SHALL keep serving after XCTest records a failure, other than from launching or switching apps. A tap, swipe, drag or long press SHALL NOT depend on XCTest finding an element. An action that does, and cannot, SHALL fail instead of retrying without end. On a screen too deep for that, back, pinch and dismissing the keyboard SHALL find their controls in the tree read in pieces and touch them there, and SHALL fail without touching when the tree cannot show what to touch.

#### Scenario: Swiping a deep screen
- **WHEN** the agent swipes on a screen 70 views deep
- **THEN** the swipe is made and the action returns

#### Scenario: Back on a deep screen
- **WHEN** the agent goes back on a pushed screen 90 views deep
- **THEN** the previous screen is shown

#### Scenario: No keyboard on a deep screen
- **WHEN** the agent hides the keyboard on a deep screen that shows none
- **THEN** the action succeeds

### Requirement: A failed iOS launch is recovered and explained
The iOS driver SHALL stop the app and replace the runner when a launch does not return in time. It SHALL say that the app is not installed when a launch failed for that; of Apple's own apps on a real iPhone, which it cannot list, it SHALL say the app may not be installed. An `act_on_device` call that launches an app SHALL be given longer than the launch's own limit, so that the recovery runs.

#### Scenario: An app that hangs as it starts
- **WHEN** the agent launches an app whose main thread never returns from starting
- **THEN** the action fails, and the next one is served

#### Scenario: An app that is not installed
- **WHEN** the agent launches a bundle id that is not installed
- **THEN** the action fails and says it is not installed

### Requirement: A restarted iOS runner keeps what its session set
A runner that replaces another of the same driver SHALL keep the locale it was told, and what the appearance and orientation were before the first change. On a real iPhone the simulated location the session set SHALL be set again on it, and the call that needed the runner SHALL fail when it cannot be.

#### Scenario: A restart between a change and its restore
- **WHEN** the runner is replaced after it set the appearance or orientation
- **THEN** putting it back gives the value from before the change

#### Scenario: A location over a restart on a real iPhone
- **WHEN** the runner is replaced after the session set a location
- **THEN** the location is set on the new runner before the call goes on

## ADDED Requirements

### Requirement: Typed text is checked on iOS as far as it can be
Of a text with a tab or delete character, or with a line break for a one-line field, the part before the first of them SHALL be checked and the rest typed after it. A screen too deep for XCTest to find the focused field SHALL be checked from the tree read in pieces.

#### Scenario: A form moved through with tabs
- **WHEN** the agent types a name, a tab and an email, and a character of the name does not arrive
- **THEN** the name is made whole before the tab is typed

#### Scenario: A field on a deep screen
- **WHEN** the agent types into a field under 90 nested views
- **THEN** the field is checked as on any other screen

### Requirement: An iOS launch the caller gave up on is recovered
When the caller gives up on a launch and the runner does not answer, the iOS driver SHALL end the app and replace the runner before it serves the next call.

#### Scenario: The caller stops waiting
- **WHEN** a launch that hangs is cancelled before the launch's own limit
- **THEN** the app is ended and the runner replaced, and the next call is served
