## ADDED Requirements

### Requirement: A check after a step that only waited keeps both first-wait screenshots
When the step before a check only waited, the screen after that step's first wait and the screen after the check's own SHALL both keep their screenshots. Over the prompt budget the check's own SHALL be dropped before the other and before that of the newest screen seen while waiting.

#### Scenario: A toast on the check's first wait
- **WHEN** the last step only waited for the screen, the check waits three times and a toast is on screen only after the check's first wait
- **THEN** the check is still shown a screenshot with the toast

### Requirement: The prompt budget drops compared screenshots first
Over the prompt budget, the screenshot from before an action, which is there only to compare, SHALL be dropped with the other compared screenshots. The screen the action ended on SHALL keep its screenshot as long as that of an action that changed an element does.

#### Scenario: A dense screen
- **WHEN** a check's prompt is over the budget, the end screen differs only in pixels and later waits list new elements
- **THEN** the compared screenshots are dropped first, and the end screen and the newest wait screen keep theirs while the element lists are trimmed

## MODIFIED Requirements

### Requirement: A message drawn only in pixels on an action's screen is judged
When a device action changed no element and the screen it ended on differs in pixels from the screen before it and from the screen now, a later check and a verifier SHALL be shown that screen and the one before the action as screenshots. Whether an element changed SHALL be decided by the element lists alone, also on a screen whose elements say nothing of what is drawn.

#### Scenario: A toast on the end screen
- **WHEN** the last step taps, and a toast that is in no element list is shown and gone before the check looks
- **THEN** the check is shown a screenshot with the toast, and the screenshot from before the tap

#### Scenario: A toast on the end screen of a canvas app
- **WHEN** an app draws its screen with no elements for what is on it, and a toast is on the screen a tap ended on
- **THEN** the check is shown a screenshot with the toast, and the screenshot from before the tap

### Requirement: The screen after a check's first wait keeps its screenshot
In a check with no device action before it, the screen after its first wait, where it differs from the one before, SHALL keep its screenshot for later turns and a verifier, as the screen an action ended on does, however many screens follow it.

#### Scenario: A toast on the first wait
- **WHEN** a check after an assert waits three times, a toast in no element list is on screen only after the first wait, and later screens list new elements
- **THEN** the check is still shown a screenshot with the toast
