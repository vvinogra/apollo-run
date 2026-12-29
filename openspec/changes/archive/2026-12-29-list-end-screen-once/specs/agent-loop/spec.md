## ADDED Requirements

### Requirement: The end screen's element list is not said twice
When the screen an action or a check's first wait ended on lists the same as the screen before it, a check and a verifier SHALL be told so rather than be given the list again. Its screenshot SHALL be shown as it would be otherwise.

#### Scenario: A first wait that changed only what is drawn
- **WHEN** a check after an assert waits, and the first wait changes what is drawn but no element
- **THEN** the elements are listed once, and the screenshot of the first wait is still shown
