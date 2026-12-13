## ADDED Requirements

### Requirement: Step and video sync
Selecting a step SHALL seek the video to that step's time and show its screenshot, actions, verdict and cost.

#### Scenario: Click step 4
- **WHEN** the user clicks step 4
- **THEN** the video jumps to step 4

### Requirement: Live progress
While a run is in progress the report SHALL update without reload.

#### Scenario: Running test
- **WHEN** a step finishes
- **THEN** it appears within 2 seconds
