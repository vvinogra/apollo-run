## MODIFIED Requirements

### Requirement: Typed text is checked on iOS as far as it can be
A tab, a delete character and, for a one-line field, a line break end what can be read back from a field. The iOS driver SHALL check the text before such a key, send the key on its own, wait for the keyboard's focus to settle, and check what follows in the field that then has the keyboard. Where no field that can be read has it, the rest SHALL be sent unchecked. A screen too deep for XCTest to find the focused field SHALL be checked from the tree read in pieces.

#### Scenario: A form moved through with tabs
- **WHEN** the agent types a name, a tab and an email, and a character of the name does not arrive
- **THEN** the name is made whole before the tab is typed

#### Scenario: The next field keeps only part
- **WHEN** the agent types a name, a Return and seven characters, and Return moves to a field that takes five
- **THEN** the action fails and says that of what followed only five of seven characters were kept

#### Scenario: A field on a deep screen
- **WHEN** the agent types into a field under 90 nested views
- **THEN** the field is checked as on any other screen

### Requirement: The iOS runner starts on an iPad simulator
The iOS simulator runner SHALL be built with a launch screen, without which XCTest cannot put it in the background on an iPad, and under a bundle id of its own, so that what an iPad simulator remembers of a runner built without one does not reach it. A runner an older version left running under the earlier id SHALL be stopped at the start. A real device's runner SHALL keep the id it is signed under.

#### Scenario: A new iPad simulator
- **WHEN** a session starts on an iPad simulator that never ran the runner
- **THEN** the driver starts

#### Scenario: An iPad simulator that ran an older runner
- **WHEN** a session starts on an iPad simulator where a runner without a launch screen failed to start
- **THEN** the driver starts, without the simulator being erased

### Requirement: A failed iOS launch is recovered and explained
The iOS driver SHALL stop the app and replace the runner when a launch does not return in time. It SHALL say that the app is not installed when a launch failed for that, and otherwise pass on what XCTest said of why it could not open the app. An `act_on_device` call that launches an app SHALL be given longer than the launch's own limit, so that the recovery runs.

#### Scenario: An app that hangs as it starts
- **WHEN** the agent launches an app whose main thread never returns from starting
- **THEN** the action fails, and the next one is served

#### Scenario: An app that is not installed
- **WHEN** the agent launches a bundle id that is not installed
- **THEN** the action fails and says it is not installed

#### Scenario: An app that exits as it starts
- **WHEN** the agent launches an installed app that XCTest reports as having exited
- **THEN** the error says that it could not be launched and gives XCTest's reason

## ADDED Requirements

### Requirement: iOS keys nothing is seen to take are said to be
With the home screen in front, typed keys SHALL NOT be refused, and SHALL carry the note that nothing was seen to take them unless a keyboard is up, the home screen's search included. On a screen too deep for XCTest to query, `input_text` SHALL carry it when a whole read shows neither a focused field nor a keyboard. A refusal to clear a field that cannot be read SHALL also say to erase a count of characters, for an input the app hides.

#### Scenario: Keys on the home screen
- **WHEN** the agent presses Return on the home screen with no keyboard up
- **THEN** the action notes that it saw nothing take it

#### Scenario: A home screen that does not say it is in front
- **WHEN** no installed app, SpringBoard included, says it is in front, as on iOS 18.5
- **THEN** the keys are judged as on the home screen

#### Scenario: Typing in the home screen's search
- **WHEN** the agent types while the search opened from the home screen has the keyboard
- **THEN** the action succeeds without the note

#### Scenario: Typing on a deep screen with nothing focused
- **WHEN** the agent types on a screen 90 views deep that shows no keyboard and has no focused field
- **THEN** the action notes that it saw nothing take the text

### Requirement: A runner XCTest cannot background is explained
Where XCTest cannot put the runner in the background, the start SHALL fail and say to restart the simulator first, as an open system dialog may cause it, and only then to erase it, saying what that deletes. It SHALL do so also with the default readiness budget.

#### Scenario: XCTest cannot background the runner
- **WHEN** XCTest reports it could not background the runner, 30 seconds after the runner started
- **THEN** the error says to shut the simulator down and boot it, and to erase it only if that does not help

### Requirement: Apple's apps on a real iPhone are looked for among all apps
To deal with a launch of one of Apple's apps on a real iPhone, the driver SHALL ask for all apps, and SHALL stop a hung one that is listed. Of one that is still not listed it SHALL say the app may not be installed.

#### Scenario: A hung system app
- **WHEN** the launch of a system app that is listed does not return in time
- **THEN** the app is stopped and the runner replaced

#### Scenario: A system app that is not listed
- **WHEN** the launch of one of Apple's apps that no list names takes the driver with it
- **THEN** the error says it may not be installed

### Requirement: iOS Home waits for the app to leave
A Home press SHALL wait, up to 5 seconds, until XCTest no longer says that the app that was in front is in front, so that the next observation and the next keys are less often judged against it.

#### Scenario: A slow transition
- **WHEN** the agent presses Home and XCTest still says the app is in front
- **THEN** the press returns once it no longer says so, or after 5 seconds

### Requirement: iOS toolbar buttons are listed
An element of no size inside a toolbar SHALL NOT take what it holds out of the iOS element tree.

#### Scenario: Done over the keyboard on iOS 26
- **WHEN** a field with a toolbar over its keyboard has the focus on iOS 26
- **THEN** the toolbar's Done button is listed once, with its bounds
