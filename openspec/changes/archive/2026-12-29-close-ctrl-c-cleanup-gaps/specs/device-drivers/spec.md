## MODIFIED Requirements

### Requirement: Session settings are restored
A driver SHALL restore, when it is released, the appearance, language, rotation and app permissions its session changed, whether the test passed, failed or was interrupted. It SHALL NOT touch a setting the session did not change, or a device whose lease was lost. A setting that cannot be restored SHALL be reported as a release warning. On Ctrl-C, a driver that died SHALL first be replaced where a restore needs it, and what could not be restored SHALL be printed.

#### Scenario: Dark mode in one test
- **WHEN** a test switches the device to dark mode and passes
- **THEN** the appearance it had before the test is set again before the next test uses the device

#### Scenario: Language and rotation
- **WHEN** a test changes the language and rotates the device, then fails
- **THEN** the earlier languages and rotation are set again, and on iOS an app launched with the test's language is stopped

#### Scenario: Permission on Android
- **WHEN** a test grants a permission the app did not have
- **THEN** release returns it to its earlier state, granted or not and asked or never asked

#### Scenario: Permission on the iOS simulator
- **WHEN** a test grants or denies a permission
- **THEN** release resets it to not asked, since the simulator cannot report the earlier state

#### Scenario: Nothing changed
- **WHEN** a test changes no setting
- **THEN** release reads and writes none

#### Scenario: Ctrl-C after the runner died
- **WHEN** the iOS runner that must put the rotation back has died and the user presses Ctrl-C
- **THEN** a new runner puts it back, and a restore that fails is printed
- **AND** where the signal ends the process, waiting for that runner leaves time to clean up the rest

#### Scenario: A restore that fails on Ctrl-C
- **WHEN** a setting cannot be put back as `apollo-run run` is cancelled with Ctrl-C
- **THEN** it is reported once, by the release of the device

### Requirement: A driver lost while restoring is replaced
A driver that dies or stops answering while release restores settings through it SHALL be replaced and the restore made again. Ctrl-C during a release SHALL wait for the restore under way. Once a replacement fails during release, no other SHALL be tried. After Ctrl-C this applies where the process goes on, and what needs no driver SHALL NOT wait for it; a second Ctrl-C ends the wait. A process the signal ends has no time to start a driver.

#### Scenario: A driver dies during a restore
- **WHEN** the driver dies as release puts the orientation back
- **THEN** another driver is started and puts it back

#### Scenario: No replacement starts
- **WHEN** two settings need the driver and no new one can start
- **THEN** one replacement is tried, and release reports what stayed changed

#### Scenario: A second Ctrl-C while a driver is replaced
- **WHEN** the driver that must put a setting back has died, and the user presses Ctrl-C twice during `apollo-run run`
- **THEN** the settings that need no driver were put back at the first, and the second ends the wait for the driver and releases the rest
