## RENAMED Requirements

- FROM: `### Requirement: A second typing short of a key is set right`
- TO: `### Requirement: A second typing short of one or two keys is set right`

## MODIFIED Requirements

### Requirement: Screenshot and elements of the same screen
A settled observation from an Android driver with `observe_when_stable` SHALL hold a screenshot and an element tree of the same screen. When the screen changes while they are read, the driver SHALL read both again within the cap.

#### Scenario: A tap opens a screen slowly
- **WHEN** a tap opens a new screen that is drawn after the wait has started, within half a second of its last accessibility event
- **THEN** the screenshot and the elements are both from the old screen or both from the new one

#### Scenario: Small updates that never stop
- **WHEN** a screen's accessibility events come less than 200 ms or more than half a second apart and its frames match
- **THEN** the wait returns `stable: true` before the cap plus one read

#### Scenario: Updates a few hundred milliseconds apart
- **WHEN** a screen's accessibility events come 200 to 500 ms apart and its frames match
- **THEN** the wait can end at its cap with `stable: false`, as its read of the elements waits for half a second without an event

#### Scenario: A single reading of a changing screen
- **WHEN** a wait with a cap too short to settle ends on a screen that keeps changing
- **THEN** the last read of the elements does not wait for a quiet screen


### Requirement: A second typing short of one or two keys is set right
After `input_text` on Android typed a text a second time, a field holding a start of the text and then all of it but one key SHALL be set to the text, or the action SHALL fail with counts only. So SHALL one holding at least two keys of the start and then all of a text of five keys or more but two, unless that could be the text with keys lost alone or differs only in characters other than letters and digits. Password fields and texts with a line break are not asked.

#### Scenario: The first try arrives ahead of a second one that lost a key
- **WHEN** the field reads `qa@q@example.com` after `qa@example.com` was typed twice
- **THEN** the driver sets the text, and the field holds `qa@example.com`

#### Scenario: The second try lost two keys
- **WHEN** the field reads `qa@q@exmple.com` after `qa@example.com` was typed twice
- **THEN** the driver sets the text, and the field holds `qa@example.com`

#### Scenario: A field doubles a mark
- **WHEN** the field reads `00  a1 b0` after `00 a1 b0` was typed twice
- **THEN** the field is left as it is
