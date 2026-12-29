## MODIFIED Requirements

### Requirement: A simulator recording is stopped only once it records
`startRecording` on an iOS simulator SHALL return once `simctl` says it records, waiting at most a few seconds for that. A stop SHALL NOT signal a recorder that has not said so until it does or 20 s more pass, and SHALL give it 30 s to write the video. A release SHALL end a recorder within 5 s. A test run SHALL wait 35 s for a stop. A stop that is not clean SHALL say how the recorder ended.

#### Scenario: A slow machine
- **WHEN** `simctl` takes several seconds to start recording and the recording is stopped at once
- **THEN** it is signalled only after it records, and the video is written

#### Scenario: A slow write
- **WHEN** `simctl` takes 12 seconds to write the video out after the stop
- **THEN** the stop succeeds, and a test run keeps the video

#### Scenario: A recorder that does not stop
- **WHEN** the driver is released while the recorder ignores the stop
- **THEN** the recorder is killed within 5 seconds

## ADDED Requirements

### Requirement: A driver lost while restoring is replaced
A driver that dies or stops answering while release restores settings through it SHALL be replaced and the restore made again. Ctrl-C during a release SHALL wait for the restore under way. Once a replacement fails during release, no other SHALL be tried. After Ctrl-C this applies where the process goes on: a process the signal ends has no time to start a driver.

#### Scenario: A driver dies during a restore
- **WHEN** the driver dies as release puts the orientation back
- **THEN** another driver is started and puts it back

#### Scenario: No replacement starts
- **WHEN** two settings need the driver and no new one can start
- **THEN** one replacement is tried, and release reports what stayed changed
