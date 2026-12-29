## ADDED Requirements

### Requirement: A message drawn only in pixels during a wait is judged
Of the screens seen around waits that list no new element and differ in pixels, the two newest SHALL be shown as screenshots to later turns of a check and to a verifier, with the screenshot from before the action, so that a message already there is known to be old. The prompt budget SHALL drop them before it trims or drops anything else. The newest screen seen around the waits that lists new elements SHALL be shown to a check's later turns with its screenshot, as to a verifier.

#### Scenario: A toast outside the element tree
- **WHEN** a toast that is in no element list is on screen only between two waits
- **THEN** the check is shown a screenshot with the toast, and the screenshot from before the action

### Requirement: A device reached over the network stays online
On an Android device that cannot switch its network because it is reached over it, the planner SHALL be told not to take it offline in the Settings app or quick settings either, and to answer failed when the goal needs it offline.

#### Scenario: A goal that needs the device offline
- **WHEN** a step on a device reached with `adb connect` asks to go offline
- **THEN** the planner is told the device cannot go offline and why
