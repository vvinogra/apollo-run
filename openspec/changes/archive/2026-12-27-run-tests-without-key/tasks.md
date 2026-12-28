## 1. The calling agent as the model
- [x] 1.1 `HostModel`: questions, schema-checked answers, instructions and images sent once per run, screens with a secret held back, idle limit
- [x] 1.2 `run_tests` `model`, the fallback when no configured model can be called, `question` in the run status, `answer_run`
- [x] 1.3 The test's timeout pauses while a question waits; longer teardown limit; no cost counted against the server's total
- [x] 1.4 Tests: pass, fail, secret, invalid answer, stop, idle, shards, fallback, timeout pause
- [x] 1.5 Docs, README, plugin README, skills, doctor wording
