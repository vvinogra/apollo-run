## ADDED Requirements

### Requirement: Settle wait ends at its cap
A settle wait on an Android driver with `observe_when_stable` SHALL end at its cap. Past it, the driver SHALL wait for a quiet screen only up to half a second before each read of the elements; the rest of the call SHALL be the time that capturing, reading and encoding take.

#### Scenario: A screen that is never idle
- **WHEN** a screen reports changes all the time and the cap is 5 s
- **THEN** once the cap is used up, each read of the elements waits half a second for quiet and no longer

#### Scenario: Events during a long poll
- **WHEN** events arrive between two frames taken long apart
- **THEN** the driver learns within a fraction of a second that the screen was not quiet
