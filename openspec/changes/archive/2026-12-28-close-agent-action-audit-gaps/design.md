## Context

The items come from an audit (bead `appolo-n2y.6`). Each was re-checked on `main` after PR #156, which already rejects at load a `device:` action on a step whose platform is fixed.

## Goals / Non-Goals

**Goals:** nothing claims a success or offers an action it cannot deliver; a test can express platform differences and slow screens.

**Non-Goals:** clipboard support; a profile per test; failing a cross-platform test at load because `--platform` was given (the run-time failure stays, per environment-actions).

## Decisions

- **Platform-limited steps are filtered before the attempt, not skipped inside it.** `testForPlatforms` returns the test without the steps of other platforms, once the devices are leased. Reports, budgets and the replay key chain then see only real steps; a new step status would have to reach every report format. Alternative: a `skipped` step record.
- **The driver says what it cannot do** (`Driver.unsupportedActions`), and the agent filters its catalog and schema with it. Alternative: derive it in the agent from platform and device kind, which would duplicate the drivers' rules.
- **Role synonyms are applied by the selector matcher**, not by the hierarchy parser, so recorded replay selectors and element lists keep the driver's names.
- **Unknown roles are accepted unless they are one edit from a known one.** Android roles come from class names, so the set is open.
- **`set_location` is checked on the host and on the device.** With the mock location app-op `ignore` or `default`, Android drops the mock calls without an error (seen on API 34), so the host reads the app-op back; with `deny` it throws, which the driver now reports instead of logging.
- **Clipboard calls are removed, not implemented.** Nothing called them and no document promised them.
- **Profile per test is removed from the spec**, the smaller fix: a profile changes cost, which the person running decides.

## Risks / Trade-offs

- [A custom Android view named one letter off a known role is refused] → select it by `id:` or text.
- [`role:text` now also finds an iOS multi-line text view] → it holds text; documented.
- [Old driver APKs still declare the removed calls] → host and drivers ship in one package version.
