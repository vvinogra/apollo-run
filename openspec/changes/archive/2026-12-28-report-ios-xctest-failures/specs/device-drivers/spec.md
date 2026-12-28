## MODIFIED Requirements

### Requirement: An iOS action that XCTest cannot do leaves the runner up
The iOS driver SHALL keep serving after XCTest records a failure, other than from launching or switching apps. A tap, swipe, drag or long press SHALL NOT depend on XCTest finding an element. An action that does, and cannot, SHALL fail instead of retrying without end; back, pinch and dismissing the keyboard SHALL say the screen is too deep.

#### Scenario: Swiping a deep screen
- **WHEN** the agent swipes on a screen 70 views deep
- **THEN** the swipe is made and the action returns

#### Scenario: Back on a deep screen
- **WHEN** the agent goes back on a screen 70 views deep
- **THEN** the action fails and says the screen is too deep to find the back button

## ADDED Requirements

### Requirement: An iOS action XCTest records a failure for is answered as failed
The iOS driver SHALL answer as failed, with XCTest's reason, a launch, app switch, Home press, `rotate`, back, pinch, deep link, or appearance or location change that XCTest records a failure for. A launch or a switch of app that XCTest cannot do SHALL end the runner, so that the host starts it again, rather than leave it answering nothing.

#### Scenario: A deep link nothing opens on a real iPhone
- **WHEN** the agent opens a deep link and XCTest records that it could not
- **THEN** the action fails and gives XCTest's reason

#### Scenario: Launching an app that is not installed
- **WHEN** the agent launches an app that is not installed
- **THEN** the action fails and the next one is served
