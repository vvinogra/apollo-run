#!/usr/bin/env bash
# Boots a second Android emulator next to the one android-emulator-runner started
# (emulator-5554), for the on-device multi-device test. CI only: it creates an AVD
# from the system image the action already installed and waits for the boot.
#
#   scripts/ci-second-emulator.sh <api-level> [port] [target]
#
# The emulator keeps running in the background; the runner VM is thrown away.
set -euo pipefail

api="${1:?api level}"
port="${2:-5556}"
target="${3:-default}"
serial="emulator-${port}"
image="system-images;android-${api};${target};x86_64"
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:?ANDROID_HOME is not set}}"
avdmanager="$(command -v avdmanager || echo "${sdk}/cmdline-tools/latest/bin/avdmanager")"
logs="${APOLLO_DEVICE_ARTIFACTS:-device-artifacts}"
mkdir -p "$logs"

echo no | "$avdmanager" create avd --force -n apollo-second -k "$image" >/dev/null
nohup "${sdk}/emulator/emulator" -avd apollo-second -port "$port" \
  -no-window -memory 3072 -cores 2 -gpu swiftshader_indirect -no-snapshot -noaudio -no-boot-anim \
  >"${logs}/second-emulator.log" 2>&1 &

deadline=$((SECONDS + 600))
until [ "$(adb -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "$serial did not finish booting in 600 s" >&2
    tail -50 "${logs}/second-emulator.log" >&2 || true
    exit 1
  fi
  sleep 5
done
# boot_completed comes before the launcher is up; wait for it to have focus, so the
# first device actions do not race the launcher's start.
until adb -s "$serial" shell dumpsys window 2>/dev/null | grep 'mCurrentFocus=.*[Ll]auncher' >/dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "$serial booted but its launcher never took focus" >&2
    adb -s "$serial" shell dumpsys window 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp' >&2 || true
    exit 1
  fi
  adb -s "$serial" shell input keyevent 82 >/dev/null 2>&1 || true
  sleep 5
done
# Same as the action's disable-animations for the first emulator.
for key in window_animation_scale transition_animation_scale animator_duration_scale; do
  for _ in 1 2 3; do adb -s "$serial" shell settings put global "$key" 0 && break; sleep 2; done || true
done
# Two emulators share a few vCPUs, so a system process can be slow to answer right after boot:
# its "isn't responding" dialog (foreground package "android") would sit on top of the app under
# test. Hide crash/ANR dialogs on both emulators and close any already showing.
for s in emulator-5554 "$serial"; do
  adb -s "$s" shell settings put global hide_error_dialogs 1 || true
  adb -s "$s" shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1 || true
done
echo "$serial booted"
adb devices
