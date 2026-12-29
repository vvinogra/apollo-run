## ADDED Requirements

### Requirement: Keys nothing was seen to take
Typing or a key that the driver says nothing was seen to take SHALL be a replay miss at that action, although it was sent: the live agent SHALL be told so and judge the screen, and the step's entry SHALL NOT be healed.

#### Scenario: Keys nothing was seen to take
- **WHEN** a replayed step types where nothing is seen to take the keys
- **THEN** nothing more is replayed, and the step passes only if the live agent says so
