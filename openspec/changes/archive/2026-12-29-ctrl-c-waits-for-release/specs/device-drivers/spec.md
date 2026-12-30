## ADDED Requirements

### Requirement: A second Ctrl-C waits for a release under way
A second Ctrl-C during `apollo-run run` SHALL wait for a device release already under way as for one it starts itself, at most 2 s in all, before the run exits.

#### Scenario: A release is under way
- **WHEN** a device is being released and the user presses Ctrl-C a second time
- **THEN** the run exits once that release has ended, or after 2 s
