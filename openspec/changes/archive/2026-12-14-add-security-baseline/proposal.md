## Why

Both sources shipped real holes: finalrun path traversal and XSS (#129); artemis adb and notifier shell injection (#55, #99, #139), unauthenticated HTTP API, unrestricted adb shell, auto-installed debug-signed APK.

## What Changes

- No shell strings: processes are spawned with argument arrays only
- Device command allowlist
- Run ids and artifact paths validated; report never uses raw HTML
- Any HTTP surface binds to localhost and requires a token
- Helpers installed only with consent and checked by SHA-256 (artemis #119)
- SECURITY.md

## Out of scope

Sandboxing the app under test.

## Capabilities

### New Capabilities

- `security`

## Impact

See `docs/plan.md` for how this fits the roadmap. Tracked in beads under the epic with the same name.
