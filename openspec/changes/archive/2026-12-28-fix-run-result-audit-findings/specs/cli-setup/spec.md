## ADDED Requirements

### Requirement: Dry run checks the app build
When the run would install an app (no `--no-install`), a dry run SHALL read the `app_file` of each platform a selected test could lease. It SHALL exit 3 with `app_file_invalid` when one is missing, is not an app build, or holds another app id than `app.<platform>`.

#### Scenario: A missing build
- **WHEN** `app_file.android` names a file that does not exist and an Android device is connected
- **THEN** the dry run exits 3 with `app_file_invalid`

#### Scenario: No install
- **WHEN** the same command also has `--no-install`
- **THEN** the build is not read and the dry run exits 0

### Requirement: Dry run checks the artifacts directory
A dry run SHALL exit 3 with `reports_write_failed` when the artifacts directory cannot be made or written, and SHALL still write nothing.

#### Scenario: Artifacts path is a file
- **WHEN** `--artifacts` names an existing file
- **THEN** the dry run exits 3 with `reports_write_failed`

### Requirement: Debug lines hold no base URL credentials
A provider's base URL in a debug line SHALL be written without its user, password, query and fragment. A model error SHALL hold no URL with a user or password.

#### Scenario: Credentials in a base URL
- **WHEN** a provider's `base_url` holds a user, a password and a query token
- **THEN** the debug line of each role shows the scheme, host and path only

#### Scenario: Credentials in a failed request
- **WHEN** a model request to such a base URL fails with an error that quotes the URL
- **THEN** the error message holds the URL without the user and password
