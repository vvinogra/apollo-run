## ADDED Requirements

### Requirement: Screenshot and elements of the same screen
A settled observation from an Android driver with `observe_when_stable` SHALL hold a screenshot and an element tree of the same screen. When the screen changes while they are read, the driver SHALL read both again within the cap.

#### Scenario: A tap opens a screen slowly
- **WHEN** a tap opens a new screen that is drawn only after the wait has started
- **THEN** the screenshot and the elements are both from the old screen or both from the new one

#### Scenario: Small updates that never stop
- **WHEN** a screen keeps sending accessibility events but its frames match
- **THEN** the wait returns `stable: true` before the cap plus one read
