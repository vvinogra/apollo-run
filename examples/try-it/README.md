# Try apollo-run without an app of your own

These two tests drive the Settings app that every Android emulator and iOS simulator already has,
so you can see a run end to end before you point apollo-run at your own app.

```bash
npm install -g apollo-run
export ANTHROPIC_API_KEY=...            # or the key for the provider you pick
export APOLLO_MODEL=anthropic/claude-sonnet-5-5       # or set it once with `apollo-run init --model ...` in your project
export APOLLO_ALLOW_HELPER_INSTALL=1    # lets apollo-run install its driver on the device

git clone --depth 1 https://github.com/vvinogra/apollo-run.git
cd apollo-run/examples/try-it
apollo-run doctor
apollo-run run --platform android       # an emulator or phone must be connected
apollo-run run --platform ios           # macOS: a booted iOS simulator
```

Each test is capped at $0.30. Results land in `./artifacts`: `summary.md`, `junit.xml`, and
screenshots for every step. `apollo-run report` opens them in the report viewer.

Run it a second time with the same build and only the steps whose screen changed go back to the
model. The device's Settings app has no `app_file` here, so the replay cache is written but not
read; with your own app, set `app_file:` in the env file to turn it on (see the main README).
