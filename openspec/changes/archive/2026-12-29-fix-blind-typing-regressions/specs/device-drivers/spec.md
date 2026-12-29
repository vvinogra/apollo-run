## ADDED Requirements

### Requirement: Password dots and filled digits are not mistaken after blind typing
On Android, when `input_text` started with no field focused, a password field SHALL count as holding the text only when its dots can be new: one showing as many as before only when it has the focus, one showing fewer as new ones only. A field that showed digits before and formats them SHALL hold a typed number when its digits are the old ones followed by the number, leading zeros aside.

#### Scenario: A saved password beside the field typed into
- **WHEN** a field took only part of the text and an untouched password field without focus shows as many dots as the text has characters
- **THEN** the password is not taken for the text

#### Scenario: The keys replace a saved password
- **WHEN** a password field that showed 8 dots shows 5 after `abcdef` was typed
- **THEN** from API 26 the action fails with counts only

#### Scenario: As many dots as before
- **WHEN** the focused password field shows as many dots as before, fewer than the text has characters, and no other field holds anything new
- **THEN** from API 26 the action fails with counts only, unless the text is blank or has a line break

#### Scenario: A field that fills from the right
- **WHEN** a field reading `0.00` reads `5.00` after `500` was typed
- **THEN** the action succeeds

#### Scenario: A key is lost in such a field
- **WHEN** a field reading `0.00` reads `0.50` after `500` was typed
- **THEN** from API 26 the action fails with counts only

### Requirement: A second typing short of a key is set right
On Android, after `input_text` typed a text a second time, a field that holds a start of the text followed by all of it but one key SHALL be set to the text, or the action SHALL fail with counts only. This is not asked of a password field nor of a text with a line break.

#### Scenario: The first try arrives ahead of a second one that lost a key
- **WHEN** the field reads `qa@q@example.com` after `qa@example.com` was typed twice
- **THEN** the driver sets the text, and the field holds `qa@example.com`
