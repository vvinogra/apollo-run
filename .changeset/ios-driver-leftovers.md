---
'apollo-run': minor
---

On iOS, what lies under the on-screen keyboard no longer counts as visible, and `input_text` now reads the field back: lost or swapped characters are typed again where that cannot send anything twice (else the action fails), and a text cut short by a length limit fails. CR LF is typed as one line break. A test that passed by asserting a button behind the keyboard, or that typed more than a field takes, now fails. On a real iPhone, system apps such as Safari and Settings, and a store or TestFlight install named by the env's app id, are read as themselves instead of the home screen. A long call to the iOS runner no longer loses the connection. A simulator video is no longer lost when `simctl` was slow to start recording. Building the iOS driver stops with install commands when the Swift code generators do not match the pinned versions.
