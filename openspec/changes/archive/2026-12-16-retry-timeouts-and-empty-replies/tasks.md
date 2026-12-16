## 1. Retry timeouts and empty replies
- [x] 1.1 `LlmClient.request`: one more try after a timeout, with a fresh deadline and reservation
- [x] 1.2 `LlmClient.request`: an empty reply (not `length`, not `content-filter`) is asked again within `maxAttempts`
- [x] 1.3 Tests: timeout then reply; one timeout retry only; none with `maxAttempts: 1`; empty reply asked again and charged; `length` goes to the repair turn; hung-provider runner tests see two tries
