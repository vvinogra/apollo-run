## ADDED Requirements

### Requirement: Password fields
`role:secure_text_field` SHALL find an iOS secure text field and an Android password field. `role:text_field` SHALL still find an Android password field.

#### Scenario: Android password field
- **WHEN** a test asserts `visible: role:secure_text_field` on an Android screen with a password field
- **THEN** the assertion passes

### Requirement: Roles that make not_visible pass
Loading SHALL warn about `not_visible: role:<role>` when no control is known to have the role, and when the step can run on a platform where none has it.

#### Scenario: Made-up role
- **WHEN** a test asserts `not_visible: role:password`
- **THEN** the test loads with a warning

#### Scenario: Role of one platform
- **WHEN** a test that runs on both platforms asserts `not_visible: role:image_button`
- **THEN** the warning says it always passes on ios
