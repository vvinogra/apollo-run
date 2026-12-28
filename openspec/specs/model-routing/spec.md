# model-routing Specification

## Purpose

Model routing sends every LLM call through one client that picks the model for its role (planner, grounder, verifier, summarizer) from config, on any supported provider or OpenAI-compatible endpoint, with API keys going only to the host they belong to. Every call is bounded by a timeout and the test's abort signal, its structured output is checked against a schema (with one repair retry), and its tokens and dollar cost are charged to the test and run budgets and reported per step.

## Requirements

### Requirement: Per-role models
The router SHALL resolve each role's model from config, falling back to a default model, and no package SHALL name a vendor directly.

#### Scenario: Cheap grounder
- **WHEN** config sets the grounder to a small model
- **THEN** grounder calls use it and planner calls do not

### Requirement: Custom endpoints
An OpenAI-compatible model SHALL accept `base_url` and extra headers from config or `OPENAI_BASE_URL`.

#### Scenario: Local Ollama
- **WHEN** base_url points to a local Ollama server
- **THEN** calls go there with no API key

#### Scenario: Key stays with its host
- **WHEN** `OPENAI_API_KEY` is set and a model uses an OpenAI-compatible endpoint or a named endpoint without `api_key_env`
- **THEN** the request carries no `OPENAI_API_KEY`

#### Scenario: Untrusted workspace config
- **WHEN** the workspace `apollo.config.yaml` names an env var in `api_key_env` or `headers_env` that is not allowlisted by `APOLLO_TRUSTED_CREDENTIAL_ENVS` or the CLI, or moves a built-in provider to a non-vendor `base_url`
- **THEN** the named variable is refused with a config error, and no built-in key or ambient credential is sent to that URL

### Requirement: Bounded calls
Every call SHALL have a timeout and SHALL be cancelled when the test is aborted. A call that times out SHALL get one more try with a fresh timeout, within the configured number of attempts and no more than once; a timeout while waiting out a retry backoff SHALL be final, and a call the test aborted SHALL NOT be retried.

#### Scenario: Hung provider
- **WHEN** the provider never answers
- **THEN** the call fails after the timeout and one more try, and the step is marked error

#### Scenario: Slow reply once
- **WHEN** the provider does not answer within the timeout and answers the second try in time
- **THEN** the call returns the second reply, and both tries are recorded

### Requirement: Cost accounting
Each call's tokens and dollar cost SHALL be added to the test and run totals and written to the report.

#### Scenario: Report shows cost
- **WHEN** a test finishes
- **THEN** its report lists tokens and cost per step

#### Scenario: Parallel calls near the limit
- **WHEN** several calls start at once and their estimated costs together exceed the remaining budget
- **THEN** only the calls that fit start, and the others fail with a budget error before reaching the provider

### Requirement: Schema-checked output
Every structured response SHALL be validated against its Zod schema; an invalid response SHALL be retried once with the validation error, then fail the step.

#### Scenario: Truncated JSON
- **WHEN** the model returns cut-off JSON
- **THEN** one retry happens with the error text

### Requirement: Empty replies are asked again
A reply with no text that the output token limit or a content filter did not cause SHALL be requested again, up to the configured number of attempts. Each empty reply SHALL be charged and recorded like any other reply.

#### Scenario: Empty reply once
- **WHEN** the planner's reply is empty and the next try returns a valid decision
- **THEN** the call returns that decision without a repair turn, and both replies are charged

### Requirement: Speed preset
The models config SHALL accept `speed: default | fast`, with `APOLLO_SPEED` over it. With `fast`, a role that sets no reasoning effort SHALL get `low`, and with an Anthropic default model a grounder that names no model SHALL get the small Anthropic model. A role's own settings SHALL win. With `default`, nothing SHALL change.

#### Scenario: Fast with an Anthropic default
- **WHEN** the config has `default: anthropic/claude-sonnet-5-5` and `speed: fast`, and no role settings
- **THEN** the planner uses Sonnet at low effort and the grounder uses `anthropic/claude-haiku-5-5` at low effort

#### Scenario: A role's own effort
- **WHEN** `speed: fast` and the verifier sets `reasoning_effort: high`
- **THEN** the verifier calls run at high effort

### Requirement: Structured replies as a tool call
For an Anthropic model without native structured output, a structured call SHALL offer one tool whose input schema is the reply schema and SHALL instruct the model to answer by calling it, unless the provider sets `json_tool: false`. The tool's input SHALL be validated like any structured reply, and a plain text reply SHALL still be accepted when it is valid.

#### Scenario: The planner answers through the tool
- **WHEN** the planner model is Anthropic with native structured output off and the model calls the `reply` tool
- **THEN** the tool's input is the reply, validated with the planner schema, with no repair call

#### Scenario: Turned off
- **WHEN** the provider sets `json_tool: false`
- **THEN** no tool is sent and the schema is in the system prompt as before
