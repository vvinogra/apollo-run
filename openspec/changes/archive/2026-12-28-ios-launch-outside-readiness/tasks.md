## 1. Launch outside the readiness budget
- [x] 1.1 Measure readiness on fresh simulators, without installing the runner, on a developer Mac and in CI
- [x] 1.2 Count the iOS simulator's budget from the runner's first output, and bound the launch separately
- [x] 1.3 Record the readiness and launch time and log them
- [x] 1.4 Tests on virtual time: slow launch, runner that never answers, launch that never finishes, runner that prints nothing
- [x] 1.5 Remove CI's `APOLLO_READINESS_TIMEOUT_MS`
- [x] 1.6 Name the variable in the timeout error and the environment help; read it for real iOS devices too
