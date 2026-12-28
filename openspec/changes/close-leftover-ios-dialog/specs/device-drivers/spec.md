## ADDED Requirements

### Requirement: A leftover iOS dialog does not block the start
When a system dialog on an iOS simulator keeps the XCTest runner from starting, the driver SHALL close the dialog and start the runner again within the same readiness budget. A permission the dialog asked for SHALL be left not asked, or a warning SHALL say that it is now denied. Answers given before SHALL stay. On a real device the error SHALL say to answer the dialog.

#### Scenario: Camera prompt left open
- **WHEN** a run ends with the camera prompt open on the simulator and another run starts
- **THEN** the driver starts, and the app asks for the camera again

#### Scenario: Launch that reaches the old SpringBoard
- **WHEN** the restarted runner is refused because SpringBoard is still going down
- **THEN** the driver launches it once more within the same budget

#### Scenario: Permission that cannot be reset
- **WHEN** the closed dialog asked for a permission `simctl privacy` does not know
- **THEN** the driver starts, and a warning names the app and the permission

#### Scenario: Runner that fails for another reason
- **WHEN** the runner does not start and does not report a dialog
- **THEN** SpringBoard is not restarted
