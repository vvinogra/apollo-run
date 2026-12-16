#!/usr/bin/env bash
# Runs AndroidWorld with appolo-run on this machine (see benchmarks/androidworld/README.md).
#
# Usage: benchmarks/androidworld/run-local.sh [run_appolo.py flags...]
#   e.g. benchmarks/androidworld/run-local.sh --tasks=ContactsAddContact,ClockStopWatchRunning
#
# Before: an emulator is running, started with -grpc 8554 (README, step 2), and the LLM key for the
# model is exported in this shell (ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY). The key is
# read from the environment only; nothing here writes it anywhere.
#
# The first run on a new emulator installs AndroidWorld's apps (--perform_emulator_setup), which
# takes several minutes. Later runs skip that unless AW_SETUP=1.
#
# Settings (environment): AW_HOME (default ~/.cache/appolo-androidworld) holds the Python venv and
# the android_world checkout; AW_SERIAL (default emulator-5554) picks the emulator; AW_PYTHON picks
# the Python 3.11 to build the venv with.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
AW_HOME="${AW_HOME:-$HOME/.cache/appolo-androidworld}"
AW_SHA=55ddaf5edc6f6c25673aed343907d5b9dca66f84  # android_world commit the harness was written against
SERIAL="${AW_SERIAL:-emulator-5554}"
PORT="${SERIAL#emulator-}"

die() { printf 'run-local: %s\n' "$*" >&2; exit 1; }

command -v adb > /dev/null || die "adb not found: add <Android SDK>/platform-tools to PATH"
command -v node > /dev/null || die "node not found (Node 22.12+ is needed)"
[ "$PORT" != "$SERIAL" ] || die "AW_SERIAL must be an emulator (emulator-<port>), got $SERIAL"
adb -s "$SERIAL" get-state > /dev/null 2>&1 || die "$SERIAL is not running: start it with -grpc 8554 (README, step 2)"
mcp_agent=0
summarize_only=0
prev=
for arg in "$@"; do
  case "$arg" in
    -agent=claude_mcp | --agent=claude_mcp) mcp_agent=1 ;;
    claude_mcp) case "$prev" in -agent | --agent) mcp_agent=1 ;; esac ;;
    -summarize_only | --summarize_only | -summarize_only=[tT1]* | --summarize_only=[tT1]*) summarize_only=1 ;;
  esac
  prev="$arg"
done
# --agent=claude_mcp runs a signed-in `claude` CLI, which brings its own credentials.
if [ "$mcp_agent" = 0 ] && [ "$summarize_only" = 0 ] &&
  [ -z "${ANTHROPIC_API_KEY:-}${OPENAI_API_KEY:-}${GEMINI_API_KEY:-}${GOOGLE_GENERATIVE_AI_API_KEY:-}" ]; then
  die "no LLM key in the environment: export ANTHROPIC_API_KEY (or OPENAI_API_KEY / GEMINI_API_KEY) first"
fi

# 1. appolo: build once (and again after a pull, with AW_REBUILD=1).
if [ ! -f "$ROOT/packages/cli/dist/bin.js" ] || [ "${AW_REBUILD:-}" = 1 ]; then
  (cd "$ROOT" && npm ci && npm run build)
fi
if [ ! -f "$ROOT/drivers/android/app/build/outputs/apk/debug/app-debug.apk" ] || [ "${AW_REBUILD:-}" = 1 ]; then
  "$ROOT/scripts/build-drivers-android.sh"
fi

# 2. AndroidWorld in its own venv (it pins numpy 1.26 / matplotlib 3.6: Python 3.11).
PY="${AW_PYTHON:-$(command -v python3.11 || true)}"
[ -n "$PY" ] || die "Python 3.11 not found: install it or set AW_PYTHON"
mkdir -p "$AW_HOME"
if [ ! -x "$AW_HOME/venv/bin/python" ] || [ "$(cat "$AW_HOME/installed-sha" 2>/dev/null)" != "$AW_SHA" ]; then
  rm -rf "$AW_HOME/android_world" "$AW_HOME/venv"
  git init -q "$AW_HOME/android_world"
  git -C "$AW_HOME/android_world" fetch -q --depth 1 https://github.com/google-research/android_world.git "$AW_SHA"
  git -C "$AW_HOME/android_world" checkout -q FETCH_HEAD
  "$PY" -m venv "$AW_HOME/venv"
  "$AW_HOME/venv/bin/pip" install -q --upgrade pip
  "$AW_HOME/venv/bin/pip" install -q -r "$AW_HOME/android_world/requirements.txt"
  "$AW_HOME/venv/bin/pip" install -q "$AW_HOME/android_world"
  echo "$AW_SHA" > "$AW_HOME/installed-sha"
fi

# 3. One-time app setup per emulator (AndroidWorld's own --perform_emulator_setup).
AVD="$( (adb -s "$SERIAL" emu avd name 2>/dev/null || true) | head -1 | tr -cd 'A-Za-z0-9._-')"
SETUP_MARK="$AW_HOME/setup-done-${AVD:-$PORT}"
setup=()
if [ "$summarize_only" = 0 ] && { [ "${AW_SETUP:-}" = 1 ] || [ ! -f "$SETUP_MARK" ]; }; then
  setup=(--perform_emulator_setup)
fi

# AndroidWorld reads and writes app databases, which needs a root adbd (Google APIs images allow it;
# Google Play images do not).
adb -s "$SERIAL" root > /dev/null || die "adb root failed: use a Google APIs system image, not Google Play"
adb -s "$SERIAL" wait-for-device

status=0
"$AW_HOME/venv/bin/python" "$ROOT/benchmarks/androidworld/run_appolo.py" \
  --appolo_bin "$ROOT/packages/cli/dist/bin.js" \
  --adb_path "$(command -v adb)" \
  --console_port "$PORT" \
  ${setup[@]+"${setup[@]}"} \
  "$@" || status=$?
if [ "$status" -eq 0 ] && [ "${#setup[@]}" -gt 0 ]; then touch "$SETUP_MARK"; fi
exit "$status"
