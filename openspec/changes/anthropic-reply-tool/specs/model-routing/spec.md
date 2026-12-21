## ADDED Requirements

### Requirement: Structured replies as a tool call
For an Anthropic model without native structured output, a structured call SHALL offer one tool whose input schema is the reply schema and SHALL instruct the model to answer by calling it, unless the provider sets `json_tool: false`. The tool's input SHALL be validated like any structured reply, and a plain text reply SHALL still be accepted when it is valid.

#### Scenario: The planner answers through the tool
- **WHEN** the planner model is Anthropic with native structured output off and the model calls the `reply` tool
- **THEN** the tool's input is the reply, validated with the planner schema, with no repair call

#### Scenario: Turned off
- **WHEN** the provider sets `json_tool: false`
- **THEN** no tool is sent and the schema is in the system prompt as before
