## ADDED Requirements

### Requirement: The run page names the suite and the flows
The report viewer's run page SHALL show the suite's name and description and the flows with a name or a description, when `summary.json` has them.

#### Scenario: A summary with a suite
- **WHEN** the run page shows a `summary.json` with `suite` and `flows`
- **THEN** it shows the suite's name and description and each named or described flow, as text
