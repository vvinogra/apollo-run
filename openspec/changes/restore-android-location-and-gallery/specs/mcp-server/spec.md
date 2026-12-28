## ADDED Requirements

### Requirement: The host is told what the device cannot do
`acquire_device` SHALL list the actions the leased device cannot do, and `act_on_device` SHALL refuse such an action, naming the device, before anything of the call is performed and whatever the session's opt-ins.

#### Scenario: Real iPhone
- **WHEN** a host session holds a real iPhone and asks for `set_network`
- **THEN** the call is refused and nothing is performed

#### Scenario: Batch
- **WHEN** a batch holds `back` and then an action the device cannot do
- **THEN** the whole call is refused and `back` is not performed
