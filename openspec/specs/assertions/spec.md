# assertions Specification

## Purpose

Deterministic `assert:` checks (visible, not_visible, text_equals, app_in_foreground, checked) that the runner evaluates against the live UI hierarchy without a model, waiting for the screen to settle, so a failed assertion fails the test whatever any model verdict says.

## Requirements

### Requirement: Deterministic check
An `assert:` step SHALL be evaluated against the hierarchy without calling a model.

#### Scenario: No LLM call
- **WHEN** a test has only assert steps
- **THEN** the run makes zero model calls

### Requirement: Wait before failing
An assertion SHALL retry until it passes or its timeout (default 5 s) expires.

#### Scenario: Slow screen
- **WHEN** the element appears after 2 seconds
- **THEN** the assertion passes

### Requirement: Assertions win
If an assertion fails, the test SHALL fail regardless of any model verdict.

#### Scenario: Model disagrees
- **WHEN** the verifier says pass and an assert fails
- **THEN** the test is failed
