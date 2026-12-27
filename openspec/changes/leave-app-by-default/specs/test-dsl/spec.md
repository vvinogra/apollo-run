## ADDED Requirements

### Requirement: Staying in the app
A test file SHALL accept `stay_in_app` (true or false, default false), which keeps the agent in the app under test for that test.

#### Scenario: Not a boolean
- **WHEN** a test has `stay_in_app: sometimes`
- **THEN** the loader rejects the file and names `stay_in_app` and its line
