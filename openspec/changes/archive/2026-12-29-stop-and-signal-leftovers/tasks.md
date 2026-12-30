## 1. Fixes

- [x] 1.1 The MCP server owns its exit: the drivers' shared cleanup does not end it
- [x] 1.2 A lost reader cancels `apollo-run run`
- [x] 1.3 Driver operations pass their abort signal to the commands they wait on
- [x] 1.4 `wait_for_condition` `gone` takes an empty screen as no reading
- [x] 1.5 Messages of a hurried cleanup do not count signals
