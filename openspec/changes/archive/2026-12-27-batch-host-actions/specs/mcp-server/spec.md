## ADDED Requirements

### Requirement: Batched host actions
`act_on_device` SHALL accept a list of up to 10 actions instead of one and perform them in order in one call. Every action SHALL pass the placeholder and policy checks before any is performed. Each action after the first SHALL be judged on the stable observation after the one before it, with its element indices looked up in the observation the agent named them from. A refused action or a device error SHALL stop the batch, and the result SHALL say which action stopped it and how many ran through.

#### Scenario: Filling a form in one call
- **WHEN** the agent sends typing into two fields and a tap on Log in as one `act_on_device` call
- **THEN** all three run, `completed` is 3, and the observation shows the screen after Log in

#### Scenario: A later target is gone
- **WHEN** the fourth action of a batch names an element the screen after the third no longer shows
- **THEN** the first three stay done, the fourth is not performed, and `error` names action 4

#### Scenario: One action breaks the policy
- **WHEN** any action of the batch is refused by the session's policy
- **THEN** nothing is performed and the call is refused
