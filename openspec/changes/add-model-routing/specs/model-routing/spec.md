## ADDED Requirements

### Requirement: Per-role models
The router SHALL resolve each role's model from config, falling back to a default model, and no package SHALL name a vendor directly.

#### Scenario: Cheap grounder
- **WHEN** config sets the grounder to a small model
- **THEN** grounder calls use it and planner calls do not

### Requirement: Custom endpoints
An OpenAI-compatible model SHALL accept `baseUrl` and extra headers from config or `OPENAI_BASE_URL`.

#### Scenario: Local Ollama
- **WHEN** baseUrl points to a local Ollama server
- **THEN** calls go there with no API key

### Requirement: Bounded calls
Every call SHALL have a timeout and SHALL be cancelled when the test is aborted.

#### Scenario: Hung provider
- **WHEN** the provider never answers
- **THEN** the call fails after the timeout and the step is marked error

### Requirement: Cost accounting
Each call's tokens and dollar cost SHALL be added to the test and run totals and written to the report.

#### Scenario: Report shows cost
- **WHEN** a test finishes
- **THEN** its report lists tokens and cost per step

### Requirement: Schema-checked output
Every structured response SHALL be validated against its Zod schema; an invalid response SHALL be retried once with the validation error, then fail the step.

#### Scenario: Truncated JSON
- **WHEN** the model returns cut-off JSON
- **THEN** one retry happens with the error text
