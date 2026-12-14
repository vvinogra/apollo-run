## ADDED Requirements

### Requirement: Remembered values are masked in reports
The runner SHALL replace every value a `remember` step stored in the test attempt (3 or more characters, including a value later replaced under the same name) with its `${memory.<name>}` placeholder in everything it reports: step, test and teardown messages, assertion diffs, the agent's step results and agent events, whether or not the run has a vault. `remember` messages SHALL NOT quote screen text. The model SHALL still receive the values in the goals it is given.

#### Scenario: Value typed on bob and checked by a failing assertion
- **WHEN** alice remembers `code`, bob types it, and a `text_equals` on bob with `${memory.code}` fails
- **THEN** the result, its records and every event show `${memory.code}` and never the value

#### Scenario: Ambiguous remember
- **WHEN** a `remember` selector matches two elements until the timeout
- **THEN** the step fails with a message listing the matches' roles and ids, not their texts

#### Scenario: Value on screen before it is remembered
- **WHEN** a step before the `remember` step shows the value and its agent reasons about it
- **THEN** the test result masks the value there too; events sent before the read (that step's agent, step and assertion events) keep it, and events from the read on mask it

#### Scenario: Short value
- **WHEN** the remembered value has fewer than 3 characters
- **THEN** it is not masked, since masking it would garble ordinary text; matching is exact (case and spacing included)
