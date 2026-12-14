#!/usr/bin/env bash
# Boots a second Android emulator next to the one android-emulator-runner started
# (emulator-5554), for the on-device multi-device test. CI only: it creates an AVD
# from the system image the action already installed and waits for the boot.
#
#   scripts/ci-second-emulator.sh <api-level> [port]
#
# The emulator keeps running in the background; the runner VM is thrown away.
set -euo pipefail

api="${1:?api level}"
port="${2:-5556}"
serial="emulator-${port}"
image="system-images;android-${api};google_apis;x86_64"
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:?ANDROID_HOME is not set}}"
avdmanager="${sdk}/cmdline-tools/latest/bin/avdmanager"
logs="${APPOLO_DEVICE_ARTIFACTS:-device-artifacts}"
mkdir -p "$logs"

echo no | "$avdmanager" create avd --force -n appolo-second -k "$image" -d pixel_6 >/dev/null
nohup "${sdk}/emulator/emulator" -avd appolo-second -port "$port" \
  -no-window -gpu swiftshader_indirect -no-snapshot -noaudio -no-boot-anim \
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
# Same as the action's disable-animations for the first emulator.
for key in window_animation_scale transition_animation_scale animator_duration_scale; do
  adb -s "$serial" shell settings put global "$key" 0
done
adb -s "$serial" shell input keyevent 82 || true
echo "$serial booted"
adb devices
