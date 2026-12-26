## Why

Tools of this kind have shipped real holes: path traversal and XSS, adb and notifier shell injection, unauthenticated HTTP API, unrestricted adb shell, auto-installed debug-signed APK.

## What Changes

- No shell strings: processes are spawned with argument arrays only
- Device command allowlist
- Run ids and artifact paths validated; report never uses raw HTML
- Any HTTP surface binds to localhost and requires a token
- Helpers installed only with consent and checked by SHA-256
- SECURITY.md

## Out of scope

Sandboxing the app under test.

## Capabilities

### New Capabilities

- `security`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
