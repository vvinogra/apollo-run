## ADDED Requirements

### Requirement: Exploration skill
The bundled skills SHALL include `apollo-explore-app`, which has the agent walk an app through the host-mode tools to find bugs nobody reported. It SHALL set a limit of actions or screens and SHALL have the agent check the log, the requests and the screen as it goes. A bug SHALL count as confirmed only when it was triggered a second time after the app was stopped and launched again.

#### Scenario: Seen once
- **WHEN** a problem does not come back after a fresh start
- **THEN** the agent reports it as seen once and saves no test for it

### Requirement: Explored bugs become failing tests
`apollo-explore-app` SHALL have the agent save each confirmed bug as a test that asserts the expected behaviour and starts by stopping and launching the app, unless a test cannot check it. The agent SHALL check that the assert does not hold while the bug is on the screen.

#### Scenario: A crash is found
- **WHEN** the agent, following the skill, triggers a crash twice, the second time after stopping and launching the app
- **THEN** it saves the shortest steps with `save_as_test` and asserts for the state the crash prevented and for the app being in the foreground, and reports the crash with its trace

#### Scenario: A bug no test can check
- **WHEN** a bug shows only in the log or the requests
- **THEN** the agent reports it with its evidence and saves no test that would pass

### Requirement: Exploration does no harm
`apollo-explore-app` SHALL have the agent do nothing that cannot be undone or that reaches other people, unless the user allowed it, and list what it left out as not tested.

#### Scenario: An irreversible action
- **WHEN** a screen offers a payment, a message to someone or a deletion of data the agent did not create
- **THEN** the agent does not perform it and lists it as not tested, unless the user allowed it

### Requirement: Saved restart is one step
`save_as_test` SHALL write stopping an app and launching the same app right after as one step, so no step of the test ends with the app closed.

#### Scenario: Restart recorded
- **WHEN** the picked steps hold `kill_app` directly followed by `launch_app` of the same app
- **THEN** the test has the one step "Stop the app and launch it again"

### Requirement: Saved checks are tried on the screen
`save_as_test` SHALL return in `assertsHold` whether each `assert` holds on the session's latest observation, judged as a run judges it, with secret values masked. It SHALL write the test whatever the result.

#### Scenario: A check that would pass with the bug
- **WHEN** the screen shows `Loading` and the check is `not_visible: Loading spinner`
- **THEN** `assertsHold` says it holds, so the agent sees that the test would not fail
