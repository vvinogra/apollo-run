## MODIFIED Requirements

### Requirement: Releases from version tags
A pushed tag `v<semver>` SHALL publish that version with npm provenance, under the `latest` dist-tag, or `next` for a prerelease, after the tests pass. A manual run SHALL do everything except the upload.

#### Scenario: Prerelease tag
- **WHEN** `v0.2.0-rc.1` is pushed
- **THEN** `apollo-run@0.2.0-rc.1` is published under the `next` dist-tag

## ADDED Requirements

### Requirement: Releases from a release PR
Every push to main SHALL keep a release PR up to date with the next version, derived from the Conventional Commit titles merged since the last release, and its CHANGELOG.md section. Merging that PR SHALL tag the version, create the GitHub release and publish the version from the same workflow run, after the tests pass. Pushes that hold no releasable change SHALL publish nothing.

#### Scenario: Merging the release PR
- **WHEN** a `feat:` PR has merged since 0.1.0 and the release PR is merged
- **THEN** `v0.2.0` is tagged and `apollo-run@0.2.0` is published under the `latest` dist-tag

#### Scenario: Docs-only push
- **WHEN** only `docs:` commits merged since the last release
- **THEN** no release PR proposes a version and nothing is published
