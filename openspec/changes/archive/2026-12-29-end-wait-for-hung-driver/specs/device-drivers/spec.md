## MODIFIED Requirements

### Requirement: A driver lost while restoring is replaced
A driver that dies or stops answering while release restores settings through it SHALL be replaced and the restore made again. Ctrl-C during a release SHALL wait for the restore under way. Once a replacement fails during release, no other SHALL be tried. After Ctrl-C this applies where the process goes on, and what needs no driver SHALL NOT wait for it; a second Ctrl-C ends the wait within 1 s, for a driver that hangs too. A process the signal ends has no time to start a driver.

#### Scenario: A driver dies during a restore
- **WHEN** the driver dies as release puts the orientation back
- **THEN** another driver is started and puts it back

#### Scenario: No replacement starts
- **WHEN** two settings need the driver and no new one can start
- **THEN** one replacement is tried, and release reports what stayed changed

#### Scenario: A second Ctrl-C while a driver is replaced
- **WHEN** the driver that must put a setting back has died, and the user presses Ctrl-C twice during `apollo-run run`
- **THEN** the settings that need no driver were put back at the first, and the second ends the wait for the driver and releases the rest

#### Scenario: A second Ctrl-C while a driver hangs
- **WHEN** the driver does not answer as it puts a setting back, and the user presses Ctrl-C twice during `apollo-run run`
- **THEN** the driver is waited for at most 1 s more and then stopped with the rest, and each setting that stayed changed is printed
