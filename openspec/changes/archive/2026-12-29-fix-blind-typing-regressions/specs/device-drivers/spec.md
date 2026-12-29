## ADDED Requirements

### Requirement: Saved password dots are not taken for typed text
On Android, when `input_text` started with no field focused, a password field that shows as many dots as before SHALL count as typed into only when it has the focus. When no field holds anything new, the only filled password field, if focused, SHALL be judged by all its dots where they are more than half of the text and fewer than it has besides spaces and punctuation a field may drop; from API 26, for a text without a tab or line break.

#### Scenario: A saved password beside the field typed into
- **WHEN** a field took only part of the text and an untouched password field without focus shows as many dots as the text has characters
- **THEN** the password is not taken for the text

#### Scenario: The keys replace a saved password
- **WHEN** the focused password field showed 8 dots and shows 5 after `abcdef` was typed, with nothing new anywhere else
- **THEN** from API 26 the action fails with counts only

#### Scenario: As many dots as before
- **WHEN** the focused password field shows 5 dots, as before, after `abcdef` was typed, with nothing new anywhere else
- **THEN** from API 26 the action fails with counts only

### Requirement: A number filled from the right is not failed
On Android, when `input_text` started with no field focused, a field that showed a number with a separator SHALL hold a typed number when it shows the same separator with as many digits after it, and its digits are the old ones followed by the typed ones, or the typed ones alone where these do not start with the old ones, leading zeros aside. A typed decimal part SHALL count only where the field shows as many digits, at most two.

#### Scenario: A field that fills from the right
- **WHEN** a field reading `0.00` reads `5.00` after `500` was typed
- **THEN** the action succeeds

#### Scenario: The keys replace what such a field held
- **WHEN** a field reading `12.00` reads `5.00` after `500` was typed
- **THEN** the action succeeds

#### Scenario: A key is lost in such a field
- **WHEN** a field reading `0.00` reads `0.50` after `500` was typed
- **THEN** from API 26 the action fails with counts only

#### Scenario: A separator moves
- **WHEN** a field reading `0` reads `.125` after `1.25` was typed
- **THEN** it is not taken for filled from the right, and the driver sets the text

### Requirement: A second typing short of a key is set right
On Android, after `input_text` typed a text a second time, a field that holds a start of the text followed by all of it but one key SHALL be set to the text, or the action SHALL fail with counts only. This is not asked of a password field nor of a text with a line break.

#### Scenario: The first try arrives ahead of a second one that lost a key
- **WHEN** the field reads `qa@q@example.com` after `qa@example.com` was typed twice
- **THEN** the driver sets the text, and the field holds `qa@example.com`
