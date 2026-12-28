# Try apollo-run without an app of your own

These two tests drive the Settings app that every Android emulator and iOS simulator already has,
so you can see a run end to end before you point apollo-run at your own app.

```bash
npm install -g apollo-run
export ANTHROPIC_API_KEY=...            # or the key for the provider you pick
export APOLLO_MODEL=anthropic/claude-sonnet-5-5       # or set it once with `apollo-run init --model ...` in your project

git clone --depth 1 https://github.com/vvinogra/apollo-run.git
cd apollo-run/examples/try-it
apollo-run doctor
apollo-run run --platform android       # an emulator or phone must be connected
apollo-run run --platform ios           # macOS: a booted iOS simulator
```

Each test is capped at $0.30. Results land in `./artifacts`: `summary.md`, `junit.xml`, and
screenshots for every step. `apollo-run report` serves them in the report viewer: open the URL
it prints.

Runs here always call the model: the replay cache is read only when the env file names your app
build (`app_file:`), and the Settings app has none. With your own app, set `app_file:` and a rerun
replays the steps that passed with no model call (see the main README; a step that asks to check something is still looked at once).
