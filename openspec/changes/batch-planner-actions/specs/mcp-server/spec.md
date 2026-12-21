## ADDED Requirements

### Requirement: Points in later batched host actions are checked
When an `act` call holds several actions, a point target of any action after the first SHALL run only when the element that point named in the observation before the call is still in place on the screen the action is judged on and still holds the point; for a swipe or drag, its scroll container may stand in for it, and for a swipe that element or container may have new bounds. Otherwise the action SHALL NOT be performed and the batch SHALL stop with an `error` that says the screen changed.

#### Scenario: Point on an element that is still there
- **WHEN** a batch types into two fields by index and then taps Log in by its point
- **THEN** all three actions run

#### Scenario: Point picked on a screen that is gone
- **WHEN** a batch taps Log in and then taps a point where the Email field was on the sign-in form
- **THEN** the first actions stay done, the tap at the point is not performed, and `error` names action 4 and says the screen changed

#### Scenario: Repeated swipe on a scrolling list
- **WHEN** a batch swipes twice at the same point on a list, and the first swipe moved the row under the point
- **THEN** the second swipe runs, because the list that holds the point is still in place

#### Scenario: Swipe after the window was laid out again
- **WHEN** a batch hides the keyboard, which resizes the window's root view, and then swipes at a point on that view
- **THEN** the swipe runs, because the same view is still shown holding the point, while a tap at that point is refused
