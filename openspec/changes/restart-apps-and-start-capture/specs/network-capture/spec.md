## ADDED Requirements

### Requirement: Capture readiness is seen at once
The capture SHALL make mitmdump write each log line as it is logged, so the line that says it is listening arrives when it is, whatever buffering Python uses for a pipe.

#### Scenario: Output to a pipe
- **WHEN** mitmdump 12.3.1 is started with its output going to a pipe and no Python setting in the environment
- **THEN** the capture is ready within its time limit
