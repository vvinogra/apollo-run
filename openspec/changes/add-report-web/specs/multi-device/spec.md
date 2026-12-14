## MODIFIED Requirements

### Requirement: Remembered values are masked in reports
The runner SHALL replace every value a `remember` step stored in any attempt of the test (3 or more characters, a replaced one too) with its `${memory.<name>}` placeholder in everything it reports: messages, run problems, assertion diffs, step results, the network summary, agent events and, once the attempts end, every attempt's saved events and HAR, with or without a vault. `remember` messages SHALL NOT quote screen text. The model SHALL still get the values in its goals.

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

#### Scenario: Recording of the value
- **WHEN** the attempt was recorded with `--record-video` and one of its screenshots is deleted for showing a remembered value
- **THEN** its video is deleted too (it holds the same frames) and its `video` event records `omitted: memory`, which the report shows as a recording left out

#### Scenario: Value shown in an attempt that never read it
- **WHEN** attempt 1 fails before its `remember` step with the code on screen, and attempt 2 remembers it and passes
- **THEN** once the attempts end, attempt 1's saved events, screenshots and HAR are masked with attempt 2's values as attempt 2's are, both result lines say `memoryMasked: ["code"]` (keys, never values), and the rerun failure in summary.json and JUnit shows `${memory.code}`

#### Scenario: Retry error quoting a remembered value
- **WHEN** attempt 1 remembers the code and fails, and the retry errors before its `remember` step with a message quoting the code
- **THEN** the retry problem in summary.json, JUnit and stderr, and the rerun failure, show `${memory.code}`; the retry's sink gets its result masked with attempt 1's values already

#### Scenario: Attempts that remembered the same value
- **WHEN** both attempts remember the same code
- **THEN** each is masked once, when it finishes, and neither is rewritten again

#### Scenario: Value in a request
- **WHEN** a test with `--capture-network` sends a remembered value in a request URL
- **THEN** the test's network summary and its `network.har` show `${memory.<name>}` in its place; a value the app sent URL-encoded (a value with spaces) is not masked there

#### Scenario: Runner error after a remember step
- **WHEN** a runner error ends the attempt after a `remember` step stored a value
- **THEN** the sink is still finished with the attempt's values, so its saved events are masked and `memoryMasked` names their keys; before any value is stored nothing is marked

#### Scenario: Process exits before the attempt finishes
- **WHEN** the process exits before the attempt finishes, or while its events are rewritten, or the rewrite fails
- **THEN** events.jsonl stays as it was written, its `memoryMasked` naming only the keys of an earlier rewrite (none before one), and may hold the value (a documented residual); a half-written copy is deleted when that attempt's directory is next used

#### Scenario: Short value
- **WHEN** the remembered value has fewer than 3 characters
- **THEN** it is not masked, since masking it would garble ordinary text; matching is exact (case and spacing included)
