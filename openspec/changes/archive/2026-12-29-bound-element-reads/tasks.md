## 1. Driver

- [x] 1.1 Wait for a quiet screen with a per-call limit and list the window roots without a further wait
- [x] 1.2 Remove the settle wait's use of the process-wide limit

## 2. Tests

- [x] 2.1 A source check that nothing in the driver sets the process-wide limit
- [x] 2.2 A smoke check that times an observation and `GetHierarchy` on a screen that is never idle
