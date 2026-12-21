## 1. Batched act
- [x] 1.1 `act` input `actions` (1 to 10), exclusive with `action`; time limit grows per extra action
- [x] 1.2 Policy and placeholder checks on every action first; later actions judged on the stable observation after the one before; stop at the first refusal or device error (`error`, `completed`)
- [x] 1.3 `timings` in the result
- [x] 1.4 Tests: a form in one call, a gone target stops the batch, policy and secret refusals, exclusive inputs
- [x] 1.5 docs/mcp.md and the apollo-reproduce-bug skill
