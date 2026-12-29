## MODIFIED Requirements

### Requirement: iOS text needs a field
On iOS, `input_text` with text, `erase_text` with a count, and `press_key` with Return or Delete SHALL fail and say so where a text field is on screen and nothing is seen to have the keyboard. Where there is no field to tap either, as an input an app hides looks, they SHALL be sent, and the action SHALL note that nothing was seen to take them.

#### Scenario: Typing with nothing focused
- **WHEN** the agent types while a text field is on screen and nothing has the keyboard
- **THEN** the action fails and asks for a tap on the field

#### Scenario: An input the app hides
- **WHEN** the agent types into a hidden field that has the keyboard, with no keyboard up and no other field on screen
- **THEN** the text reaches it and the action notes that it saw nothing take it

### Requirement: A simulator recording is stopped only once it records
`startRecording` on an iOS simulator SHALL return once `simctl` says it records, waiting at most a few seconds for that. A stop SHALL NOT signal a recorder that has not said so until it does or 20 s more pass, and SHALL give it 30 s to write the video. A release SHALL end a recorder within 5 s. A test run and `record_screen` SHALL wait for a stop longer than the driver may take. A stop that is not clean SHALL say how the recorder ended.

#### Scenario: A slow machine
- **WHEN** `simctl` takes several seconds to start recording and the recording is stopped at once
- **THEN** it is signalled only after it records, and the video is written

#### Scenario: A slow write
- **WHEN** `simctl` takes 12 seconds to write the video out after the stop
- **THEN** the stop succeeds, and a test run keeps the video

#### Scenario: The slowest stop the driver allows
- **WHEN** a stop takes as long as the driver allows
- **THEN** a test run and `record_screen` keep the video

#### Scenario: A recorder that does not stop
- **WHEN** the driver is released while the recorder ignores the stop
- **THEN** the recorder is killed within 5 seconds

### Requirement: The iOS runner starts on an iPad simulator
The iOS simulator runner SHALL be built with a launch screen, without which XCTest cannot put it in the background on an iPad. Where XCTest cannot, the start SHALL fail and say that erasing the simulator clears what iPadOS remembered of an older runner, also with the default readiness budget.

#### Scenario: A new iPad simulator
- **WHEN** a session starts on an iPad simulator that never ran the runner
- **THEN** the driver starts

#### Scenario: An iPad simulator that ran an older runner
- **WHEN** XCTest reports it could not background the runner, 30 seconds after the runner started
- **THEN** the error says how to erase the simulator
