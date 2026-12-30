## ADDED Requirements

### Requirement: A part-read screen does not show that an element is gone
`wait_for_condition` with `gone` SHALL NOT match on a screen read only in part that does not show the element. When such a wait times out on one, `detail` SHALL say that the screen was read only in part.

#### Scenario: Gone on a part-read screen
- **WHEN** the agent waits for an element to be gone and every screen is read only in part, without it
- **THEN** wait_for_condition returns not matched, and `detail` says the screen was read only in part

### Requirement: install_app reports progress
While `install_app` runs for a request that carries a progress token, the server SHALL send progress notifications for that request, the first at once and then at least every 10 seconds, each saying what the call is doing.

#### Scenario: A long install
- **WHEN** a client asks for progress and the install takes 90 s
- **THEN** it receives notifications with increasing progress while the call runs

#### Scenario: An install without a progress token
- **WHEN** the request carries no progress token
- **THEN** no notification is sent
