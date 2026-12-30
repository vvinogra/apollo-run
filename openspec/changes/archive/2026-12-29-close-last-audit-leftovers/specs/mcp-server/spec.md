## MODIFIED Requirements

### Requirement: The host is told what the device cannot do
`acquire_device` SHALL list the kinds of action the leased device cannot do, and `act_on_device` SHALL refuse one of those, naming the device, before anything of the call is performed and whatever the session's opt-ins. On an Android device reached over the network, `set_network` is one of them, and the refusal SHALL say why.

#### Scenario: Real iPhone
- **WHEN** a host session holds a real iPhone and asks for `set_network`
- **THEN** the call is refused and nothing is performed

#### Scenario: Batch
- **WHEN** a batch holds `back` and then an action the device cannot do
- **THEN** the whole call is refused and `back` is not performed

#### Scenario: Wireless debugging
- **WHEN** a host session holds a device with the serial `192.168.1.20:5555` and asks for `set_network`
- **THEN** the refusal says the device is reached over the network, and nothing is performed
