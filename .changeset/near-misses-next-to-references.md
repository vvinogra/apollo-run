---
'apollo-run': patch
---

Near misses of a reference that still loaded are now rejected: one right before or after a reference (`${secret.password}${secrets.pin}`) or around one (`${secrets.${memory.a}}`), and an alias or typo without braces or without a dollar sign (`$vars.user`, `{secret.password}`). `diagnose_setup` reports the warnings of `apollo.config.yaml` once, under `workspace`.
