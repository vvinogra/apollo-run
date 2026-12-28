## ADDED Requirements

### Requirement: Input clear of the Home key's deadline
The Android driver SHALL NOT have a gesture, tap or key going on 500 ms after a Home key that it pressed, because Android may drop input at that moment. It SHALL wait only when the input would overlap that moment.

#### Scenario: Swipe right after Home
- **WHEN** a swipe is requested right after Home
- **THEN** the driver starts it once the deadline has passed, and Android does not refuse it

#### Scenario: Swipe after an observation
- **WHEN** a swipe is requested more than 600 ms after Home
- **THEN** it starts at once
