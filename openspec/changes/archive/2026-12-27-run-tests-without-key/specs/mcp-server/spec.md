## ADDED Requirements

### Requirement: Runs answered by the calling agent
`run_tests` SHALL run tests without a configured model or provider key by asking the calling agent for every decision a model would make. It SHALL do so when called with `model: host`, or when `model` is left out and the configured planner model cannot be called. The run status SHALL carry the open question, and `answer_run` SHALL take the answer, check it against the schema of a model's reply and return the next question or the end.

#### Scenario: No key
- **WHEN** no model is configured and the agent calls run_tests, then answers each question with answer_run
- **THEN** the tests run on the device to a verdict, at no cost, with the same reports as any run

#### Scenario: An answer that does not fit
- **WHEN** an answer does not match the question's schema
- **THEN** the call is refused with the validation error and the question stays open

### Requirement: Questions keep secrets
No secret value SHALL be in a question to the calling agent, and a screenshot of a screen that shows one SHALL NOT be sent.

#### Scenario: A secret on the screen
- **WHEN** a step typed a secret and the next question shows that screen
- **THEN** the screenshot is held back, and the prompt lists the screen's texts with the secret masked

### Requirement: Waiting for the calling agent
The time a question waits SHALL NOT count against the test's time limit, and a question that is never answered SHALL NOT hold the device for good.

#### Scenario: A slow answer
- **WHEN** the agent takes longer to answer than the test's time limit
- **THEN** the test goes on where it was

#### Scenario: Nobody answers
- **WHEN** a question is left unanswered for 10 minutes
- **THEN** the run is stopped, its reports are written and its device is released
