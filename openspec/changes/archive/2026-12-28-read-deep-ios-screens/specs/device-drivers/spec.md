## ADDED Requirements

### Requirement: Deep iOS screens are read
The iOS driver SHALL read a view tree that XCTest cannot take in one snapshot in pieces, with each element's parent, attributes and bounds as a shallower screen would give them. It reads at most 200 pieces after the first; past that, or where a piece cannot be read, the tree ends there.

#### Scenario: A screen 70 views deep
- **WHEN** the app's content sits under 70 nested views
- **THEN** the hierarchy holds the content, and `assert: visible` of a field on it passes

### Requirement: An iOS action that XCTest cannot do leaves the runner up
The iOS driver SHALL keep serving after XCTest records a failure. A tap, swipe, drag or long press SHALL NOT depend on XCTest finding an element. An action that does, and cannot, SHALL fail instead of retrying without end; back and dismissing the keyboard SHALL say the screen is too deep.

#### Scenario: Swiping a deep screen
- **WHEN** the agent swipes on a screen 70 views deep
- **THEN** the swipe is made and the action returns

#### Scenario: Back on a deep screen
- **WHEN** the agent goes back on a screen 70 views deep
- **THEN** the action fails and says the screen is too deep to find the back button

### Requirement: iOS touches land in an app drawn turned
The iOS driver SHALL touch the screen where the view tree places an element, in an app drawn in any orientation.

#### Scenario: A tap in a landscape-only app
- **WHEN** the app is drawn in landscape on a device held upright and the agent taps the back button where the tree has it
- **THEN** the app goes back
