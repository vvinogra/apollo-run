## Context

`packages/spec` compiles every selected test before a device is leased, so it is where a mistake can
be reported with a file and line. It is a leaf package (zod, yaml); the selector parser lives in
`assertions`, the push rules in `devices` (with grpc) and the inbox rules in `otp`.

## Goals / Non-Goals

**Goals:** one set of rules for load time and run time, so they cannot drift; no new failure for a
workspace that runs today.

**Non-Goals:** checks that depend on the device, secret values or `--platform`.

## Decisions

- **Selector syntax moves to `spec`**, and `assertions` re-exports it. The matcher stays in
  `assertions`. Alternative: `spec` depends on `assertions`, which already depends on `spec`.
- **Push rules move to `security`** (no dependencies) as a pure function; `devices` calls it and keeps
  its error type, `spec` calls it at load. Alternative: `spec` depends on `devices` and pulls in grpc.
- **Inbox rules stay in `otp`**: `spec` builds the inbox with a resolver that returns a dummy key, so
  load and run accept exactly the same settings.
- **Near misses only.** A reference is flagged when its namespace is one of the four, a listed alias or
  one typo away, in a `${...}`, `{...}` or `$x.y` shape (an alias or typo in `{...}` needs its closing
  brace). Rejecting every unknown `${...}` would break tests that type such text on purpose.
- **Platform support is checked only when the platform is fixed** by the role or a single `platforms:`
  entry. `--platform` is left out: it chooses among platforms a test already allows.
- **Config problems are warnings.** A run that works today keeps working; other tools may keep their
  own keys in the file. `allow:` is already warned about by its loader, so it is not repeated.
- **Row selectors** are resolved in selection, not by filtering on ids afterwards, so a file literally
  named `x[1].yaml` still wins and a row that does not exist is an error before the run.

## Risks / Trade-offs

- [A near-miss rule flags text meant literally] → the alias list is short and typo matches need a
  `.name` part; `description` is not checked.
- [A test that relied on a late, ignored failure now stops the run] → such a test could not pass; the
  error names the line.
