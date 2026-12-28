## MODIFIED Requirements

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
