## ADDED Requirements

### Requirement: Deep iOS screens are read
The iOS driver SHALL return the whole view tree of a screen that XCTest cannot read in one snapshot, with each element's parent, attributes and bounds as a shallower screen would give them.

#### Scenario: A screen 70 views deep
- **WHEN** the app's content sits under 70 nested views
- **THEN** the hierarchy holds the content, and `assert: visible` of a field on it passes

### Requirement: An iOS action that XCTest cannot do leaves the runner up
The iOS driver SHALL keep serving after XCTest records a failure, except one from launching or switching to an app, which XCTest cannot go on from: the runner SHALL then end, so that the host starts it again, rather than stop answering. A tap, swipe, drag or long press SHALL NOT depend on XCTest finding an element. An action that does, and cannot, SHALL fail with a reason instead of retrying without end. An action for which XCTest records a failure SHALL be answered as failed, with that reason.

#### Scenario: Swiping a deep screen
- **WHEN** the agent swipes on a screen 70 views deep
- **THEN** the swipe is made and the action returns

#### Scenario: A deep link nothing opens on a real iPhone
- **WHEN** the agent opens a deep link and XCTest records that it could not
- **THEN** the action fails and gives XCTest's reason

#### Scenario: Launching an app that is not installed
- **WHEN** the agent launches an app that is not installed
- **THEN** the action fails and the next one is served

#### Scenario: Back on a deep screen
- **WHEN** the agent goes back on a screen 70 views deep
- **THEN** the action fails and says the screen is too deep to find the back button

### Requirement: iOS touches land in an app drawn turned
The iOS driver SHALL touch the screen where the view tree places an element, in an app drawn in any orientation.

#### Scenario: A tap in a landscape-only app
- **WHEN** the app is drawn in landscape on a device held upright and the agent taps the back button where the tree has it
- **THEN** the app goes back
