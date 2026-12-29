## ADDED Requirements

### Requirement: A message drawn only in pixels on an action's screen is judged
When a device action changed no element and the screen it ended on differs in pixels from the screen before it and from the screen now, a later check and a verifier SHALL be shown that screen and the one before the action as screenshots.

#### Scenario: A toast on the end screen
- **WHEN** the last step taps, and a toast that is in no element list is shown and gone before the check looks
- **THEN** the check is shown a screenshot with the toast, and the screenshot from before the tap

### Requirement: The screen after a check's first wait keeps its screenshot
In a check with no device action before it, the screen after its first wait, where it differs from the one before, SHALL keep its screenshot for later turns and a verifier, as the screen an action ended on does, however many screens follow it.

#### Scenario: A toast on the first wait
- **WHEN** a check after an assert waits three times, a toast in no element list is on screen only after the first wait, and later screens list new elements
- **THEN** the check is still shown a screenshot with the toast

## MODIFIED Requirements

### Requirement: A message drawn only in pixels during a wait is judged
Of the screens seen around waits that list no new element and differ in pixels, the two newest SHALL be shown as screenshots to later turns of a check and to a verifier, with the screenshot from before the action, so that a message already there is known to be old. The prompt budget SHALL drop them before it trims or drops anything else. The newest screen seen around the waits that lists new elements SHALL be shown to a check's later turns with its screenshot, as to a verifier.

#### Scenario: A toast outside the element tree
- **WHEN** a toast that is in no element list is on screen only between two waits
- **THEN** the check is shown a screenshot with the toast, and the screenshot from before the action

#### Scenario: A toast on a canvas screen
- **WHEN** an app draws its screen with no elements for what is on it, and a toast is on screen between two waits
- **THEN** the screen with the toast counts as listing no new element and is shown as a screenshot
