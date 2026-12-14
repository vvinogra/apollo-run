## MODIFIED Requirements

### Requirement: Remembered values are masked in reports
The runner SHALL replace every value a `remember` step stored in the test attempt (3 or more characters, including a value later replaced under the same name) with its `${memory.<name>}` placeholder in everything it reports: step, test and teardown messages, assertion diffs, the agent's step results, agent events and, once the attempt ends, its saved events, with or without a vault. `remember` messages SHALL NOT quote screen text. The model SHALL still get the values in its goals.

#### Scenario: Value typed on bob and checked by a failing assertion
- **WHEN** alice remembers `code`, bob types it, and a `text_equals` on bob with `${memory.code}` fails
- **THEN** the result, its records and every event show `${memory.code}` and never the value

#### Scenario: Ambiguous remember
- **WHEN** a `remember` selector matches two elements until the timeout
- **THEN** the step fails with a message listing the matches' roles and ids, not their texts

#### Scenario: Value on screen before it is remembered
- **WHEN** a step before the `remember` step shows the value and its agent reasons about it
- **THEN** the test result masks the value there too; events sent before the read keep it as they were sent, events from the read on mask it, and once the attempt finishes its saved events.jsonl holds the value nowhere, on every device

#### Scenario: Screenshot of the value before it is remembered
- **WHEN** a screen observed before the `remember` step held the value as text in its recorded hierarchy
- **THEN** its screenshot is deleted when the attempt finishes and its event records `omitted: memory`; a screenshot whose hierarchy did not hold the value is kept

#### Scenario: Process exits before the attempt finishes
- **WHEN** the process exits before the attempt finishes, or while its events are rewritten
- **THEN** events.jsonl stays as it was written and may hold the value (a documented residual); a half-written copy is deleted when that attempt's directory is next used

#### Scenario: Short value
- **WHEN** the remembered value has fewer than 3 characters
- **THEN** it is not masked, since masking it would garble ordinary text; matching is exact (case and spacing included)
