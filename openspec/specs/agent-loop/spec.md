# agent-loop Specification

## Purpose

The agent loop runs one test step on a device: it observes the screen, plans an action, grounds its target and acts, under two profiles (`flash` and `pro`), with a no-progress guard and a bounded prompt context in both. Pre-action validation and the independent verdict are `pro` only: `flash` acts on the observation it planned on and takes the planner's verdict, except that `--verify-expected` has the verifier judge `expected_state` text.

## Requirements

### Requirement: Two profiles
The agent SHALL support `flash` and `pro` profiles, selectable per run.

#### Scenario: Fast smoke run
- **WHEN** a run uses `--profile flash` without `--verify-expected`
- **THEN** no separate verifier call is made per step

### Requirement: Pre-action validation
In `pro`, before an action the agent SHALL check the target element against a fresh observation of the live hierarchy. When the element moved and is uniquely identifiable, the agent SHALL act on its new position; otherwise (missing, ambiguous, or one of several identical elements whose surroundings changed) the agent SHALL re-ground it once on the fresh observation.

#### Scenario: Element moved
- **WHEN** a list scrolled between observe and act and the target is the only element of its kind
- **THEN** the agent acts on the element's new position instead of tapping the old point

#### Scenario: Ambiguous or missing target
- **WHEN** the target is gone from the fresh observation, several matches moved, or the target is one of identical per-row buttons and another row now sits in its place
- **THEN** the agent re-grounds the target once instead of guessing

### Requirement: Independent verdict
A step's final verdict in `pro` SHALL come from a verifier call that did not choose the action.

#### Scenario: Planner claims success
- **WHEN** the planner says done but the screen still shows an error
- **THEN** the verifier returns fail

### Requirement: No-progress guard
The agent SHALL stop a step after N actions with no screen change or repeated identical actions, and report it as failed with cause `stuck`. The planner SHALL get one verdict-only turn first, as after the last allowed action.

#### Scenario: Tap loop
- **WHEN** the agent taps the same point 4 times with no change
- **THEN** the step fails as stuck

### Requirement: Bounded context
Prompts SHALL stay under the configured token budget by summarising older turns.

#### Scenario: Long test
- **WHEN** a test runs 60 actions
- **THEN** no prompt exceeds the budget

### Requirement: Planner reads long editable text
The planner's and the verifier's element lists SHALL show an editable field's text up to 4,000 characters with its line breaks, at most a third of the list's character budget (before escaping), and cut shorter, down to the usual field limit, rather than left out when less of the budget is left. Line breaks SHALL NOT start a new line of the list.

#### Scenario: Long note
- **WHEN** the screen shows an editor holding a 3,000-character note
- **THEN** the planner's element list holds the whole note, line breaks included

#### Scenario: Trimmed list
- **WHEN** the context budget trims the list to 3,000 characters
- **THEN** the editor's text is cut to 1,000 characters, ending with an ellipsis

### Requirement: Planner keeps notes across turns
On each later turn of a step, the planner SHALL be shown its last plan and its notes, which new text replaces and blank or "nothing new" text keeps. Both SHALL be scrubbed, cut (plan 2,000, notes 4,000 characters), shown as JSON strings labelled as data, and never shown to that step's verifier. Over the budget, the plan SHALL go before the element list is trimmed, and the notes after every other reduction but the cut of earlier steps' kept values.

#### Scenario: Value read before leaving the app
- **WHEN** the planner writes the recipes it read in a file into its notes and then opens another app
- **THEN** its next turns' prompts hold those notes

#### Scenario: Empty notes keep the earlier ones
- **WHEN** a later reply's notes are empty
- **THEN** the next prompt shows the earlier notes again

### Requirement: Swipes stay above the keyboard
With a docked on-screen keyboard shown, a swipe SHALL start and end above its top edge: its region SHALL be the part of the target's region, or of the screen below the top tenth when it names no target, above that edge. When the target reaches under it and less than an eighth of the screen's height of the target (a fortieth for a left or right swipe) is above, the swipe SHALL NOT be performed and the error SHALL ask to hide the keyboard. Without a keyboard, swipes SHALL be unchanged.

#### Scenario: Form under the keyboard
- **WHEN** the planner swipes up on a form whose lower part the keyboard covers
- **THEN** the swipe runs in the part of the form above the keyboard

#### Scenario: Target mostly under the keyboard
- **WHEN** the planner swipes on a list of which only 100 px is above the keyboard
- **THEN** nothing is swiped and the error asks to hide the keyboard first

#### Scenario: No keyboard
- **WHEN** no keyboard is shown
- **THEN** the swipe runs over the whole target region, as before

### Requirement: Later steps know the earlier ones
Each action step, teardown included, SHALL be shown what the action and device steps of the attempt that ran before it were told to do, failed ones marked, and what their planners kept for later. The planner SHALL get both, and in `pro` the verifier too. A step that never started SHALL NOT be listed. Each attempt SHALL start with none.

#### Scenario: Value compared later
- **WHEN** one step is asked to remember a time shown on screen and a later step to verify an answer quotes it
- **THEN** the later step's prompts hold the kept time

#### Scenario: Teardown after a failure
- **WHEN** a step fails after an earlier one kept the name of the item it added
- **THEN** the teardown step is told both steps, the second marked failed, and the kept name

#### Scenario: Retry
- **WHEN** an attempt fails and the test is retried
- **THEN** the first step of the new attempt is told nothing of earlier steps

### Requirement: Steps keep values for later ones
A planner reply's `keep` SHALL add to what its step keeps, blanks and "nothing new" or "nothing to keep" text adding nothing, and a repeated text becoming the latest one. Only that SHALL reach later steps: a step's notes and plan SHALL NOT.

#### Scenario: Scratch notes stay in their step
- **WHEN** a step writes notes and keeps nothing
- **THEN** later steps are shown none of them

### Requirement: Earlier steps are bounded data
What a step is told of earlier ones SHALL be scrubbed, then cut: 6,000 characters of steps, the oldest lines first, and 4,000 of kept values, the longest first. Kept values SHALL be shown as JSON strings labelled as data. Over the prompt budget, the steps' text SHALL go before the current step's notes are cut, and the kept values after them.

#### Scenario: A short value among long ones
- **WHEN** an early step kept a time and later steps kept more than 4,000 characters
- **THEN** the time is still shown whole

### Requirement: Batched actions
With `batch_actions` above 1 (models config, or `APOLLO_BATCH_ACTIONS`), a planner turn MAY give up to that many actions, and the loop SHALL perform them in order with no planner turn in between, each counting against the step's action budget as usual. With `batch_actions` 1 (the default) nothing SHALL change.

#### Scenario: A form filled in one turn
- **WHEN** `batch_actions` is 3 and the planner gives typing into two fields of the current screen and a tap on Save, each with its index
- **THEN** the three actions run with no planner or grounder call in between, and the next planner turn sees one history line for each

### Requirement: A batch stops when the screen is not as planned
The loop SHALL perform a later action of a batch only when the action before it went through and, unless it was a tap, changed the screen, the app under test is in front, and each of its targets, named by an element index of the planning turn, is still on screen as that turn showed it and above the keyboard. Otherwise it SHALL drop the rest, count none of it, tell the planner on its next turn, and plan again.

#### Scenario: The screen changed under the batch
- **WHEN** a later action's element is no longer on screen as the planning turn showed it
- **THEN** that action and the rest are not performed, a `batch-dropped` event says why, and the planner gets a turn

### Requirement: The policy covers the whole batch
The action policy SHALL be checked on every action of a batch before any of them runs.

#### Scenario: A policy violation in a batch
- **WHEN** any action of a batch is one the policy refuses
- **THEN** no action of the turn is performed and the step ends as for a single refused action

### Requirement: Only actions the device can do
The planner SHALL NOT be offered an action the step's device cannot do, whatever the run's opt-ins: the action SHALL be left out of the action catalog and the reply schema, and the policy lines of the prompt SHALL NOT say it is allowed.

#### Scenario: iOS simulator
- **WHEN** a step runs on an iOS simulator with device settings allowed
- **THEN** `set_network` is not in the planner's actions, and `biometric` and `set_permissions` are

#### Scenario: Real iOS device
- **WHEN** a step runs on a real iOS device
- **THEN** `set_network`, `biometric` and `set_permissions` are not in the planner's actions

#### Scenario: Physical Android device
- **WHEN** a step runs on a physical Android device
- **THEN** `biometric` is not in the planner's actions and `set_network` is

### Requirement: A check only looks
The check of a finished step (the check-only step of `expected_state`, and the check after a replayed step) SHALL perform no action but a wait. A wait SHALL NOT count against the action limit, at most five SHALL be made, and the planner SHALL be told that limit. Any other action SHALL NOT be performed: the test SHALL fail, saying the check may only look, or end as an error if the action policy refuses that action.

#### Scenario: The model tries to fix the screen
- **WHEN** the expected state is not shown and the model asks to tap during the check
- **THEN** nothing is tapped and the test fails

#### Scenario: A check that waits
- **WHEN** the screen is still loading and the steps used every action of the test
- **THEN** the check waits, and then passes or fails on what is shown

#### Scenario: A check that keeps waiting
- **WHEN** the model asks for a sixth wait
- **THEN** the test fails

### Requirement: Cleared data needs the opt-in
When the test's policy does not allow clearing app data, the planner SHALL be told so, and that a goal which needs the data cleared from outside the app fails, naming `--allow clear-state`; a reset through the app's own screens is an ordinary goal. In a turn that only checks, the planner SHALL be told that only waiting and a verdict are accepted.

#### Scenario: A clean launch without the opt-in
- **WHEN** a step says `Launch the app with cleared state` and clear-state is not allowed
- **THEN** the planner is told to fail the step saying the run needs `--allow clear-state`, and a cleared launch it asks for anyway is refused

### Requirement: The verifier in flash
With `apollo-run run --verify-expected`, a `flash` run SHALL judge `expected_state` text with the verifier model after the planner said the check is done, as `pro` does. Without the flag the planner's verdict SHALL stand. A run that asks for it and has no model for the verifier role SHALL be a configuration error.

#### Scenario: The planner passes a wrong screen
- **WHEN** the planner says the check passed, the verifier says it failed, and `--verify-expected` was given
- **THEN** the test fails with the verifier's reason

### Requirement: A message that appears while a check waits is judged
A check-only step that waits SHALL keep the screens seen around its waits where the elements changed, and its later turns and a verifier SHALL be shown them, as far as the prompt budget allows, the newest longest. A short-lived message on one of them SHALL count on the same terms as one on a screen of the device action before the check. A wait SHALL NOT replace the screens of that action.

#### Scenario: A toast during the wait
- **WHEN** the last step shows one message, another appears while the check waits, and both are gone when the verifier looks
- **THEN** the verifier is shown a screen with each of them

#### Scenario: A toast during an earlier wait
- **WHEN** a check waits twice and a toast is up only between the two
- **THEN** the planner's next turn and the verifier are shown the screen with the toast

#### Scenario: The last step ends with an idle wait
- **WHEN** the last step taps, a toast appears, and it waits while nothing changes
- **THEN** the check is shown the screen with the toast as the one that action ended on

### Requirement: A message drawn only in pixels during a wait is judged
Of the screens seen around waits that list no new element and differ in pixels, the two newest SHALL be shown as screenshots to later turns of a check and to a verifier, with the screenshot from before the action, so that a message already there is known to be old. The prompt budget SHALL drop them before it trims or drops anything else. The newest screen seen around the waits that lists new elements SHALL be shown to a check's later turns with its screenshot, as to a verifier.

#### Scenario: A toast outside the element tree
- **WHEN** a toast that is in no element list is on screen only between two waits
- **THEN** the check is shown a screenshot with the toast, and the screenshot from before the action

#### Scenario: A toast on a canvas screen
- **WHEN** an app draws its screen with no elements for what is on it, and a toast is on screen between two waits
- **THEN** the screen with the toast counts as listing no new element and is shown as a screenshot

### Requirement: A device reached over the network stays online
On an Android device that cannot switch its network because it is reached over it, the planner SHALL be told not to take it offline in the Settings app or quick settings either, and to answer failed when the goal needs it offline.

#### Scenario: A goal that needs the device offline
- **WHEN** a step on a device reached with `adb connect` asks to go offline
- **THEN** the planner is told the device cannot go offline and why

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

### Requirement: The end screen's element list is not said twice
When the screen an action or a check's first wait ended on lists the same as the screen before it, a check and a verifier SHALL be told so rather than be given the list again. Its screenshot SHALL be shown as it would be otherwise.

#### Scenario: A first wait that changed only what is drawn
- **WHEN** a check after an assert waits, and the first wait changes what is drawn but no element
- **THEN** the elements are listed once, and the screenshot of the first wait is still shown

### Requirement: A first-wait list is left out only when the prompt holds it
The element list of the screen after a check's own first wait SHALL be left out only when the prompt holds that same list. Of the current screen the planner's prompt holds the interactive elements only, so the elements with text of a first-wait screen still on display SHALL be listed too, unless none is missing. That list takes only room the prompt has left.

#### Scenario: Text that is no interactive element
- **WHEN** a check's own first wait ends on a screen that lists what the current screen does, a text among it
- **THEN** the planner is still given that text in a list

#### Scenario: A message that stays
- **WHEN** a check waits, after an action, an assert or an earlier step's wait, and its first wait ends on a message that is no control and stays on screen
- **THEN** the planner is given the message in a list

### Requirement: A check's planner is not sent the current image twice
When the screen the step before ended on (after its last action, or its first wait if it only waited) is drawn exactly as the current screen is, a check's planner SHALL be told so rather than be sent that screenshot again.

#### Scenario: Nothing was drawn since
- **WHEN** the screen the last action ended on is still the one on the device
- **THEN** the planner is sent its screenshot once, as the current screenshot

### Requirement: Waited screens are given in the order seen
A check's planner and the verifier SHALL be given the screen after a check's own first wait after the listed screens seen before it and ahead of those seen since. A screen seen again keeps its first place, but one the check's own first wait shows again is given at that later place.

#### Scenario: An error the app got past
- **WHEN** the step before a check saw an error while waiting and the check's own first wait then sees the success
- **THEN** both prompts give the error before the success

#### Scenario: Back to where the action ended
- **WHEN** an action ends on a screen, a wait sees an error, then that screen again and then another one
- **THEN** both prompts say the app came back to the screen the action ended on

### Requirement: The previous screenshot is not sent twice
When the screenshot from before the last action is drawn exactly as another screenshot the planner is sent, it SHALL NOT be sent again: the other screenshot's heading SHALL say it is the previous screenshot too.

#### Scenario: An action that drew nothing
- **WHEN** the screen looks as it did before the last action
- **THEN** the planner is sent one screenshot, said to be both the current and the previous one

### Requirement: A return to a screen is told
A screen is listed once, so a check's planner and the verifier SHALL be told of each listed screen the app came back to after others, a last return to the current screen aside. When the screen changed again after the first such return, each listed screen's heading SHALL also say when it was on, counted from the oldest.

#### Scenario: An error that came back
- **WHEN** a wait sees an error, the app goes back to the screen the action ended on and the error shows again
- **THEN** both prompts say that the error was on after that screen was last
