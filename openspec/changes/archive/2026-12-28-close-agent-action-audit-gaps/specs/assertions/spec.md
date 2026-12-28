## ADDED Requirements

### Requirement: Portable role names
A `role:` selector SHALL find the same kind of control on both platforms for `checkbox`, `radio`, `text`, `image`, `slider`, `progress`, `text_field` and `toggle` (also written `check_box`, `radio_button`, `text_view`, `image_view`, `seek_bar`, `progress_bar`, `edit_text`, `toggle_button`), and `role:button` SHALL also find an Android image button.

#### Scenario: Android checkbox
- **WHEN** a test asserts `not_visible: role:checkbox` on an Android screen with a CheckBox
- **THEN** the assertion fails

### Requirement: Misspelled role names
Loading a test SHALL fail on a role name one edit away from a known role name and suggest it. Other unknown names SHALL be accepted, since Android roles follow view class names.

#### Scenario: Typo
- **WHEN** a test asserts `not_visible: role:checkbx`
- **THEN** loading fails and suggests `checkbox`

#### Scenario: Custom view
- **WHEN** a test asserts `visible: role:story_ring_view`
- **THEN** the test loads
