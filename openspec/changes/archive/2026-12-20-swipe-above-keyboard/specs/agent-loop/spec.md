## ADDED Requirements

### Requirement: Swipes stay above the keyboard
When the hierarchy shows a docked on-screen keyboard, a swipe SHALL start and end above its top edge: its region SHALL be the part of the target's region, or of the screen below the top tenth when it names no target, above that edge. When less than an eighth of the screen's height (at least 150 px) of the target is above it, the swipe SHALL NOT be performed and the error SHALL ask to hide the keyboard. Without a keyboard, swipes SHALL be unchanged.

#### Scenario: Form under the keyboard
- **WHEN** the planner swipes up on a form whose lower part the keyboard covers
- **THEN** the swipe runs in the part of the form above the keyboard

#### Scenario: Target mostly under the keyboard
- **WHEN** the planner swipes on a list of which only 100 px is above the keyboard
- **THEN** nothing is swiped and the error asks to hide the keyboard first

#### Scenario: No keyboard
- **WHEN** no keyboard is shown
- **THEN** the swipe runs over the whole target region, as before
