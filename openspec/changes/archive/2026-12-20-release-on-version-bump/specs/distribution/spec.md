## REMOVED Requirements

### Requirement: Releases from version tags
**Reason**: Releases now follow the version in package.json on main.
**Migration**: Bump the version with `npm version <x.y.z> --no-git-tag-version` in a PR and merge it.

## ADDED Requirements

### Requirement: Releases from a version bump on main
A push to main whose root `package.json` version has no `v<version>` tag SHALL publish that version to npm with provenance, under the `latest` dist-tag, or `next` for a prerelease, after the tests pass. It SHALL then tag the commit `v<version>` and create a GitHub release with generated notes and the npm tarball. A push whose version is already tagged SHALL publish nothing. A manual run SHALL do everything except the upload.

#### Scenario: Version bump
- **WHEN** a commit that changes the version from 0.1.0 to 0.2.0 is merged to main
- **THEN** `apollo-run@0.2.0` is published under `latest`, and the GitHub release `v0.2.0` holds its tarball

#### Scenario: No version change
- **WHEN** a docs change is merged to main and the version is still 0.2.0, already tagged
- **THEN** nothing is published and no release is created

#### Scenario: Prerelease
- **WHEN** the version on main becomes 0.3.0-rc.1
- **THEN** it is published under the `next` dist-tag and the GitHub release is marked as a prerelease
