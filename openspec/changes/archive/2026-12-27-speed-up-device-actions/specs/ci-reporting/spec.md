## ADDED Requirements

### Requirement: Time per action phase
The agent and the replay cache SHALL report how long each phase of an action took (`plan`, `ground`, `validate`, `perform`, `settle`, `verify`), the runner SHALL sum them per test, and the run summary (Markdown and `summary.json`) SHALL show, per phase, how often it ran, its average, longest and total time, and for `settle` how much of it was waiting and how many settles hit the cap. Timings SHALL hold numbers only.

#### Scenario: Slow settles are visible
- **WHEN** a run's settles hit their cap on a screen that keeps changing
- **THEN** the summary's `settle` line counts them as hitting the cap
