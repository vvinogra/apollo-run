# agent-loop Specification

## Purpose

The agent loop runs one test step on a device: it observes the screen, plans an action, grounds its target and acts, under two profiles (`flash` and `pro`), with a no-progress guard and a bounded prompt context in both. Pre-action validation and the independent verdict are `pro` only: `flash` acts on the observation it planned on and takes the planner's verdict.

## Requirements

### Requirement: Two profiles
The agent SHALL support `flash` and `pro` profiles selectable per run and per test.

#### Scenario: Fast smoke run
- **WHEN** a run uses `--profile flash`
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
On each later turn of a step, the planner SHALL be shown the plan it wrote on its last turn and its notes, which new text replaces and blank or "nothing new" text keeps. Both SHALL be scrubbed, then cut (plan 2,000, notes 4,000 characters), shown as JSON strings labelled as data, not instructions, and never shown to the verifier. Over the budget, the plan SHALL go before the element list is trimmed, and the notes SHALL be cut, then left out, only after every other reduction.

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
