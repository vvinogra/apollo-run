## ADDED Requirements

### Requirement: Exploration skill
The bundled skills SHALL include `apollo-explore-app`, which has the agent walk an app through the host-mode tools to find bugs nobody reported. It SHALL set a limit of actions or screens and SHALL have the agent check the log, the requests and the screen as it goes. A bug SHALL count as confirmed only when it was triggered a second time from a fresh launch. A confirmed bug SHALL be saved as a test that asserts the expected behaviour, unless a test cannot check it.

#### Scenario: A crash is found
- **WHEN** the agent, following the skill, triggers a crash twice from a fresh launch
- **THEN** it saves the shortest steps with `save_as_test` and an assert for the state the crash prevented, and reports the crash with its trace

#### Scenario: A bug no test can check
- **WHEN** a bug shows only in the log or the requests
- **THEN** the agent reports it with its evidence and saves no test that would pass

### Requirement: Exploration does no harm
`apollo-explore-app` SHALL have the agent do nothing that cannot be undone or that reaches other people, unless the user allowed it, and list what it left out as not tested.

#### Scenario: An irreversible action
- **WHEN** a screen offers a payment, a message to someone or a deletion of data the agent did not create
- **THEN** the agent does not perform it and lists it as not tested, unless the user allowed it
