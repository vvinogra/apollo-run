## ADDED Requirements

### Requirement: Text that arrived twice is not a success
On Android, `input_text` SHALL wait for a field to stop changing before it judges what arrived, so that keys still on their way are not typed again. A field that holds keys of the text before or after the whole text SHALL be set to the text, or the action SHALL fail with counts only. This is not asked of a password field, which shows only a length, nor of a text with a line break.

#### Scenario: Keys are late
- **WHEN** only `qa@` of `qa@example.com` has arrived when the driver first reads, and the rest follows
- **THEN** nothing is typed again and the field holds `qa@example.com`

#### Scenario: The start arrives twice
- **WHEN** the field reads `qa@qa@example.com` after `qa@example.com` was typed
- **THEN** the driver sets the text, and the field holds `qa@example.com`

#### Scenario: Keys arrive again after the text
- **WHEN** the field reads `qa@example.comqa@` after `qa@example.com` was typed
- **THEN** the driver sets the text, and the field holds `qa@example.com`

#### Scenario: The app cuts the text after it showed whole
- **WHEN** a second typing reads whole and the field then holds less of it
- **THEN** the driver does not type or set it again

#### Scenario: The field does not take the text set
- **WHEN** keys arrived twice and the field refuses to have the text set
- **THEN** the action fails with counts only
