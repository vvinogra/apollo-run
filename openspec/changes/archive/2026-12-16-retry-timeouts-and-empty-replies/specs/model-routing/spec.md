## MODIFIED Requirements

### Requirement: Bounded calls
Every call SHALL have a timeout and SHALL be cancelled when the test is aborted. A call that times out SHALL get one more try with a fresh timeout, within the configured number of attempts and no more than once; a timeout while waiting out a retry backoff SHALL be final, and a call the test aborted SHALL NOT be retried.

#### Scenario: Hung provider
- **WHEN** the provider never answers
- **THEN** the call fails after the timeout and one more try, and the step is marked error

#### Scenario: Slow reply once
- **WHEN** the provider does not answer within the timeout and answers the second try in time
- **THEN** the call returns the second reply, and both tries are recorded

## ADDED Requirements

### Requirement: Empty replies are asked again
A reply with no text that the output token limit or a content filter did not cause SHALL be requested again, up to the configured number of attempts. Each empty reply SHALL be charged and recorded like any other reply.

#### Scenario: Empty reply once
- **WHEN** the planner's reply is empty and the next try returns a valid decision
- **THEN** the call returns that decision without a repair turn, and both replies are charged
