## ADDED Requirements

### Requirement: Keys on a screen that is never idle
An Android driver SHALL wait for a quiet screen for 5 s at most before Home, which no app sees, and before the Back that closes the keyboard, whose effect it checks. A Back action SHALL still wait up to 10 s, so that an app which ignores Back while it loads can finish.

#### Scenario: Home on a screen that is never idle
- **WHEN** Home is asked on a screen whose accessibility events never stop for half a second
- **THEN** the key is sent after 5 s of waiting and not 10

#### Scenario: Back while a screen loads
- **WHEN** Back is asked while an app that ignores it is still loading, for less than 10 s
- **THEN** the key is sent after the screen is quiet

#### Scenario: A keyboard that closes by itself
- **WHEN** the keyboard closes during the wait before hiding it
- **THEN** no Back is sent
