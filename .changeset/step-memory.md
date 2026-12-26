---
'apollo-run': minor
---

Steps of a test can refer to earlier ones: each is told what the steps before it were asked to do and
the values they kept ("remember its title"). Steps from the first kept value on are not replayed from
the cache.
