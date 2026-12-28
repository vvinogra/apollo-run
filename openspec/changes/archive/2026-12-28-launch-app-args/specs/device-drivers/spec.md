## ADDED Requirements

### Requirement: Launch arguments reach the app
`launch_app` `args` SHALL reach the app: on Android as String intent extras, on iOS as `-key value` launch arguments, with the text unchanged. The Android driver SHALL fail the action for an argument it cannot put in the intent, naming its key and type and not its value, and SHALL NOT start the app without it.

#### Scenario: Android arguments
- **WHEN** `launch_app` carries `args` on Android
- **THEN** the app's intent holds each as a String extra with the same text

#### Scenario: Unsupported type
- **WHEN** the Android driver is sent an argument of a type it does not know
- **THEN** the launch fails naming the key and the type

#### Scenario: iOS arguments
- **WHEN** `launch_app` carries `args` on iOS
- **THEN** the app is started with `-key value` for each
