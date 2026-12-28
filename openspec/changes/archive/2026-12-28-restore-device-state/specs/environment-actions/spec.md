# Spec Delta

## ADDED Requirements

### Requirement: Simulated location and enrollment are undone
On an iOS simulator, a driver that set a location SHALL clear it on release, and one that enrolled Face ID or Touch ID on a simulator without enrollment SHALL remove the enrollment on release.

#### Scenario: Location in one test
- **WHEN** a test sets the location and ends
- **THEN** the simulator has no simulated location for the next test

#### Scenario: Enrollment that was already there
- **WHEN** a test runs `biometric: enroll` on a simulator that is already enrolled
- **THEN** the simulator stays enrolled after release

### Requirement: Portable permission names
Permission names SHALL mean the same on both platforms where the platform has the permission. A name a platform cannot set SHALL fail naming the ones it can, and the docs SHALL list which names work where.

#### Scenario: Name one platform lacks
- **WHEN** a test grants `notifications` on an iOS simulator
- **THEN** the step fails and lists the names the simulator takes

#### Scenario: Shared name
- **WHEN** a test grants `location_when_in_use` on Android
- **THEN** the fine and coarse location permissions are granted, and background location is not
