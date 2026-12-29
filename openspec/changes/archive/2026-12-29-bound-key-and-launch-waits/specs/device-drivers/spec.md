## ADDED Requirements

### Requirement: Keys and launches on a screen that is never idle
An Android driver SHALL wait for a quiet screen for 5 s at most before Back, Home and the key that hides the keyboard, and after the launcher or a launched app shows. It SHALL report a launched app, or the launcher after Home, only while that has a window on screen.

#### Scenario: Back on a screen that is never idle
- **WHEN** Back is pressed on a screen whose accessibility events never stop for half a second
- **THEN** the app gets the key, after 5 s of waiting and not 10

#### Scenario: A screen that goes quiet first
- **WHEN** a screen stops sending events within 5 s of a Back request
- **THEN** the key is sent once the screen is quiet

#### Scenario: An app that is slow to show its first window
- **WHEN** a launched app shows its first window 3 s after it was started
- **THEN** the launch is not reported before that window is there

#### Scenario: An app that shows no window in time
- **WHEN** a launched app has no window on screen within 10 s
- **THEN** `launch_app` fails
