#!/usr/bin/env bash
# End-to-end `apollo-run run` on a booted Android emulator (CI's android-emulator job): installs the
# sample app, starts the deterministic stub LLM (scripts/e2e/stub-llm.mjs) on loopback, runs the
# examples/e2e-android workspace through the real CLI, and fails unless the run exits 0. A run that
# fails while the system relaunched the app (a freshly booted emulator still changing its
# configuration) is run once more.
#
# Usage: scripts/e2e/run-android.sh <serial> <sample apk> <artifacts dir>
# Needs: npm run build done; APOLLO_ANDROID_DRIVER_APK and APOLLO_ANDROID_TEST_APK set (as for the
# device tests). Naming the serial is consent to install the driver helpers on that emulator.
set -euo pipefail

SERIAL="${1:?serial}"
SAMPLE_APK="${2:?sample apk}"
ARTIFACTS="${3:?artifacts dir}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mkdir -p "$ARTIFACTS"
# Absolute: the run below starts in the workspace folder.
ARTIFACTS="$(cd "$ARTIFACTS" && pwd)"

adb -s "$SERIAL" install -r -g "$SAMPLE_APK"

# A free port: a fixed one can be taken, by a device test's port forward for one.
# The file is made first: the stub's redirect may not be open yet when the loop reads it.
: > "$ARTIFACTS/stub-llm.out"
node "$ROOT/scripts/e2e/stub-llm.mjs" --port 0 > "$ARTIFACTS/stub-llm.out" 2> "$ARTIFACTS/stub-llm.log" &
STUB_PID=$!
trap 'kill "$STUB_PID" 2>/dev/null || true' EXIT
PORT=
for _ in $(seq 1 50); do
  PORT="$(sed -n 's#^stub-llm listening on http://127\.0\.0\.1:\([0-9]*\)/v1$#\1#p' "$ARTIFACTS/stub-llm.out")"
  if [ -n "$PORT" ] || ! kill -0 "$STUB_PID" 2>/dev/null; then break; fi
  sleep 0.2
done
if [ -z "$PORT" ] || ! curl -fsS "http://127.0.0.1:$PORT/health" > /dev/null; then
  echo "--- the stub LLM did not come up ---"
  cat "$ARTIFACTS/stub-llm.log" || true
  exit 1
fi
# The models config, pointing at the port the stub got.
sed "s#127\.0\.0\.1:41234#127.0.0.1:$PORT#" "$ROOT/scripts/e2e/models.yaml" > "$ARTIFACTS/models.yaml"

run_e2e() {
  (
    cd "$ROOT/examples/e2e-android"
    node "$ROOT/packages/cli/dist/bin.js" run \
      --models "$ARTIFACTS/models.yaml" \
      --artifacts "$ARTIFACTS/run" \
      --device "$SERIAL" --platform android \
      --profile flash --cache off \
      --max-cost-usd 1 --max-run-cost-usd 1 --timeout-s 300
  )
}

SINCE="$(adb -s "$SERIAL" shell date +%s.%N | tr -d '\r')"
status=0
run_e2e || status=$?
# A log that cannot be read, or that shows no such relaunch, leaves the run failed.
if [ "$status" -ne 0 ] && EVENT="$(adb -s "$SERIAL" logcat -d -b events -v epoch | node "$ROOT/scripts/e2e/system-relaunch.mjs" app.apollo.sample "$SINCE")"; then
  echo "--- the system relaunched app.apollo.sample during this run, which runs once more ---"
  echo "Event: $EVENT"
  cat "$ARTIFACTS/run/summary.md" 2>/dev/null || true
  rm -rf "$ARTIFACTS/run-relaunched"
  mv "$ARTIFACTS/run" "$ARTIFACTS/run-relaunched" 2>/dev/null || true
  # From a stopped app: nothing the first run left on screen may pass the second.
  adb -s "$SERIAL" shell am force-stop app.apollo.sample
  status=0
  run_e2e || status=$?
fi

if [ "$status" -ne 0 ]; then
  echo "--- apollo-run run exited $status: summary ---"
  cat "$ARTIFACTS/run/summary.md" 2>/dev/null || true
  echo "--- stub LLM log (tail) ---"
  tail -100 "$ARTIFACTS/stub-llm.log" || true
  adb -s "$SERIAL" logcat -d > "$ARTIFACTS/logcat.txt" || true
  echo "--- driver log (tail) ---"
  grep -iE 'apollo|AndroidRuntime|TestRunner' "$ARTIFACTS/logcat.txt" | tail -100 || true
  # A system dialog over the app fails a launch with only "in front: android": name the window.
  echo "--- focus and ANRs ---"
  adb -s "$SERIAL" shell dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' || true
  grep -E 'ANR in|not responding|FATAL EXCEPTION' "$ARTIFACTS/logcat.txt" | tail -20 || true
fi
exit "$status"
