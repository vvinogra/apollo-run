## ADDED Requirements

### Requirement: Swipes stay above the keyboard
When the hierarchy shows an on-screen keyboard docked in the lower part of the screen, a swipe SHALL start and end above the keyboard's top edge: its region SHALL be the part of the target's region, or of the whole screen when it names no target, above that edge. Without a keyboard, swipes SHALL be unchanged.

#### Scenario: Form under the keyboard
- **WHEN** the planner swipes up on a form whose lower part the keyboard covers
- **THEN** the swipe runs in the part of the form above the keyboard

#### Scenario: No keyboard
- **WHEN** no keyboard is shown
- **THEN** the swipe runs over the whole target region, as before
