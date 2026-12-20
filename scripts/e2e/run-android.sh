#!/usr/bin/env bash
# End-to-end `apollo-run run` on a booted Android emulator (CI's android-emulator job): installs the
# sample app, starts the deterministic stub LLM (scripts/e2e/stub-llm.mjs) on loopback, runs the
# examples/e2e-android workspace through the real CLI, and fails unless the run exits 0.
#
# Usage: scripts/e2e/run-android.sh <serial> <sample apk> <artifacts dir>
# Needs: npm run build done; APOLLO_ANDROID_DRIVER_APK and APOLLO_ANDROID_TEST_APK set (as for the
# device tests). Naming the serial is consent to install the driver helpers on that emulator.
set -euo pipefail

SERIAL="${1:?serial}"
SAMPLE_APK="${2:?sample apk}"
ARTIFACTS="${3:?artifacts dir}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT=41234
mkdir -p "$ARTIFACTS"

adb -s "$SERIAL" install -r -g "$SAMPLE_APK"

node "$ROOT/scripts/e2e/stub-llm.mjs" --port "$PORT" 2> "$ARTIFACTS/stub-llm.log" &
STUB_PID=$!
trap 'kill "$STUB_PID" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do
  if curl -fsS "http://127.0.0.1:$PORT/health" > /dev/null 2>&1; then break; fi
  sleep 0.2
done
# Our stub, not some other listener on the port: it must still be running.
kill -0 "$STUB_PID"
curl -fsS "http://127.0.0.1:$PORT/health" > /dev/null

status=0
(
  cd "$ROOT/examples/e2e-android"
  APOLLO_ALLOW_HELPER_INSTALL=1 node "$ROOT/packages/cli/dist/bin.js" run \
    --models "$ROOT/scripts/e2e/models.yaml" \
    --artifacts "$ARTIFACTS/run" \
    --device "$SERIAL" --platform android \
    --profile flash --cache off \
    --max-cost-usd 1 --max-run-cost-usd 1 --timeout-s 300
) || status=$?

if [ "$status" -ne 0 ]; then
  echo "--- apollo-run run exited $status: summary ---"
  cat "$ARTIFACTS/run/summary.md" 2>/dev/null || true
  echo "--- stub LLM log (tail) ---"
  tail -100 "$ARTIFACTS/stub-llm.log" || true
  adb -s "$SERIAL" logcat -d > "$ARTIFACTS/logcat.txt" || true
  echo "--- driver log (tail) ---"
  grep -iE 'apollo|AndroidRuntime|TestRunner' "$ARTIFACTS/logcat.txt" | tail -100 || true
fi
exit "$status"
