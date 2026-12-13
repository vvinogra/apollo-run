<!-- Beads epic: appolo-l6i (`bd show appolo-l6i`); each task below is a child bead. -->

## 1. test-dsl

- [x] 1.1 Schema and loader with line-numbered errors
- [x] 1.2 Env files and secret placeholders (port finalrun #175/#178 scrubbing)
- [x] 1.3 Params expansion
- [x] 1.4 Sub-flows with cycle detection
- [x] 1.5 Suites, tags, platform filters
- [x] 1.6 Unit tests for every rule above

Note: the unit-level secret handling (scoped `SecretVault.forTest`, scrubbing) is done here. Wiring
the vault into driver typing and the log/report sinks is not part of this change; it is tracked in
the agent-loop epic (runner and agent integration).
