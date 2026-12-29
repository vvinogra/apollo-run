## ADDED Requirements

### Requirement: An element read waits briefly for a quiet screen
An Android driver SHALL wait at most two seconds for a quiet screen before it reads the elements for an observation or a hierarchy call, and then read them. The wait one call makes SHALL NOT change how long another call's wait lasts.

#### Scenario: An animation that never ends
- **WHEN** a screen reports changes all the time and the host asks for an observation
- **THEN** the driver reads the elements after two seconds

#### Scenario: Two settle waits at once
- **WHEN** two settle waits with different caps run on one device
- **THEN** each read of the elements waits no longer than its own call allows
