## ADDED Requirements

### Requirement: A message that appears while a check waits is judged
When a verifier judges a check-only step that waited, it SHALL also be shown the screen the last wait changed to, where the prompt budget has room for it, and a short-lived message there SHALL count on the same terms as one on a screen of the device action before the check. A wait that changed nothing SHALL NOT replace the screens of that action.

#### Scenario: A toast during the wait
- **WHEN** the last step shows one message, another appears while the check waits, and both are gone when the verifier looks
- **THEN** the verifier is shown a screen with each of them

#### Scenario: The last step ends with an idle wait
- **WHEN** the last step taps, a toast appears, and it waits while nothing changes
- **THEN** the check is shown the screen with the toast as the one that action ended on
