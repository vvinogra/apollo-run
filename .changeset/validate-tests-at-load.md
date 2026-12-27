---
'apollo-run': minor
---

Mistakes in a test now show up in `list` and `run --dry-run`, not at the step that meets them: a near miss of a reference (`${secret.password}`, `${variable.user}`, `{secrets.x}`), which was typed as written and could pass; an empty or malformed selector; push content or a device step the only platform of the step refuses; and an incomplete inbox that a test reads. A workspace that relied on such text now fails to load. Sections of `apollo.config.yaml` that are not read, and a `limits:` there or in a `--models` file, are warnings instead of silence.

New asserts: `unchecked`, `enabled` and `disabled`, and `app_in_foreground: { android: ..., ios: ... }` for an app whose id differs per platform.

A params row can be selected by the id `list` prints (`auth/login[1]`), brace patterns such as `{auth,pay}/*` are no longer split at their commas, and a file with two YAML documents says to keep one per file. A mailpit inbox `url` or `username` holding a `${...}` reference, which was sent as written, is now refused.
