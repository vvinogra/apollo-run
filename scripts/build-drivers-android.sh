#!/usr/bin/env bash
# Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
# Modified by appolo-run: paths renamed; artifacts staged under resources/android.
#
# Builds the Android driver APKs (app + instrumentation test APK).
# Needs: JDK 17+, Android SDK (ANDROID_HOME) with platform 36 and build-tools.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_ROOT="$REPO_ROOT/drivers/android"
OUTPUT_ROOT="$REPO_ROOT/resources/android"

if [[ -z "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}" && ! -f "$ANDROID_ROOT/local.properties" ]]; then
  printf 'ANDROID_HOME is not set and drivers/android/local.properties is missing.\n' >&2
  exit 1
fi

cd "$ANDROID_ROOT"
GRADLE=./gradlew
[[ -x "$GRADLE" ]] || GRADLE=gradle
"$GRADLE" --no-daemon app:assembleDebug app:assembleDebugAndroidTest

mkdir -p "$OUTPUT_ROOT"
cp -f "$ANDROID_ROOT/app/build/outputs/apk/debug/app-debug.apk" "$OUTPUT_ROOT/app-debug.apk"
cp -f "$ANDROID_ROOT/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk" "$OUTPUT_ROOT/app-debug-androidTest.apk"

printf 'Android driver APKs staged in %s\n' "$OUTPUT_ROOT"
printf 'Use them with APPOLO_ANDROID_DRIVER_APK=%s APPOLO_ANDROID_TEST_APK=%s\n' \
  "$OUTPUT_ROOT/app-debug.apk" "$OUTPUT_ROOT/app-debug-androidTest.apk"
