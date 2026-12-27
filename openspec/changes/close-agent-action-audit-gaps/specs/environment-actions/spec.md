## ADDED Requirements

### Requirement: A push step says how it was delivered
The message of a passed push step SHALL say the notification was sent to the app only when it was delivered to the app. On Android without `android_action` it SHALL say the shell posted a notification that does not reach the app.

#### Scenario: Android shell notification
- **WHEN** an Android push step has no `android_action`
- **THEN** the step's message says the notification was posted by the shell, not delivered to the app, and names `android_action`

#### Scenario: Delivered push
- **WHEN** a push goes to an iOS simulator, or to an Android receiver named by `android_action`
- **THEN** the step's message says it was sent to the app id
