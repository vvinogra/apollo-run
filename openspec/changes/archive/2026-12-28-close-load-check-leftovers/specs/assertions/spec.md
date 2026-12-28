## ADDED Requirements

### Requirement: Password fields
`role:secure_text_field` SHALL find an iOS secure text field and an Android password field. `role:text_field` SHALL still find an Android password field.

#### Scenario: Android password field
- **WHEN** a test asserts `visible: role:secure_text_field` on an Android screen with a password field
- **THEN** the assertion passes

### Requirement: Roles that make not_visible pass
Loading SHALL warn about `not_visible: role:<role>` when no control is known to have the role (a misspelling of a known role fails loading instead), and when the step can run on a platform where none has it.

#### Scenario: Made-up role
- **WHEN** a test asserts `not_visible: role:password`
- **THEN** the test loads with a warning

#### Scenario: Role of one platform
- **WHEN** a test that runs on both platforms asserts `not_visible: role:image_button`
- **THEN** the warning says it always passes on ios

### Requirement: Text views
`role:text` SHALL find a label on both platforms and an Android `text_view`. `role:text_view` SHALL find only a node of that role, so it does not find an iOS label.

#### Scenario: iOS label
- **WHEN** a test asserts `visible: role:text_view` on an iOS screen with only labels
- **THEN** the assertion fails
