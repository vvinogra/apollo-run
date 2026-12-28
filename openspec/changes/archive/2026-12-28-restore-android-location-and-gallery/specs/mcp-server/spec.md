## ADDED Requirements

### Requirement: The host is told what the device cannot do
`acquire_device` SHALL list the kinds of action the leased device cannot do, and `act_on_device` SHALL refuse one of those, naming the device, before anything of the call is performed and whatever the session's opt-ins. `set_network` offline over a network serial is not listed: it fails when performed.

#### Scenario: Real iPhone
- **WHEN** a host session holds a real iPhone and asks for `set_network`
- **THEN** the call is refused and nothing is performed

#### Scenario: Batch
- **WHEN** a batch holds `back` and then an action the device cannot do
- **THEN** the whole call is refused and `back` is not performed
