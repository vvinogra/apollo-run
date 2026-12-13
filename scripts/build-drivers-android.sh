#!/usr/bin/env bash
# Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
# Modified by appolo-run: paths renamed; artifacts staged under resources/android;
# SHA-256 manifest written for the host's install check.
#
# Builds the Android driver APKs (app + instrumentation test APK).
# Needs: JDK 17+, Android SDK (ANDROID_HOME) with platform 36 and build-tools, node.
# Writes appolo-checksums.json next to the APKs; the host installs them only
# with consent and when the hashes match.
set -euo pipefail

# Writes appolo-checksums.json (artifact file name -> SHA-256) into a directory.
# The host refuses to install a helper whose hash differs (artemis #119). A
# directory (.app bundle) hashes to the SHA-256 of "<sha256 of file>  <relative
# path>\n" for every regular file, sorted by path; packages/devices/src/core/
# integrity.ts computes the same value.
write_checksums() {
  node --input-type=module -e "$CHECKSUM_JS" "$@"
}
CHECKSUM_JS=$(cat <<'JS'
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const [dir, ...artifacts] = process.argv.slice(1);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const list = (root, rel = '') => readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => {
  const p = rel ? `${rel}/${e.name}` : e.name;
  return e.isDirectory() ? list(root, p) : e.isFile() ? [p] : [];
});
const hash = (p) => (lstatSync(p).isDirectory()
  ? sha(list(p).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map((r) => `${sha(readFileSync(join(p, r)))}  ${r}\n`).join(''))
  : sha(readFileSync(p)));
const file = join(dir, 'appolo-checksums.json');
const manifest = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
for (const a of artifacts) manifest[basename(a)] = hash(a);
writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
JS
)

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
"$GRADLE" --no-daemon app:assembleDebug app:assembleDebugAndroidTest sample:assembleDebug

mkdir -p "$OUTPUT_ROOT"
cp -f "$ANDROID_ROOT/app/build/outputs/apk/debug/app-debug.apk" "$OUTPUT_ROOT/app-debug.apk"
cp -f "$ANDROID_ROOT/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk" "$OUTPUT_ROOT/app-debug-androidTest.apk"
# The sample app under test used by the on-device CI jobs; it is not a driver helper.
cp -f "$ANDROID_ROOT/sample/build/outputs/apk/debug/sample-debug.apk" "$OUTPUT_ROOT/sample-debug.apk"

# Pin the checksums next to every copy the host may install from.
APK_OUT="$ANDROID_ROOT/app/build/outputs/apk"
rm -f "$APK_OUT/debug/appolo-checksums.json" "$APK_OUT/androidTest/debug/appolo-checksums.json" "$OUTPUT_ROOT/appolo-checksums.json"
write_checksums "$APK_OUT/debug" "$APK_OUT/debug/app-debug.apk"
write_checksums "$APK_OUT/androidTest/debug" "$APK_OUT/androidTest/debug/app-debug-androidTest.apk"
write_checksums "$OUTPUT_ROOT" "$OUTPUT_ROOT/app-debug.apk" "$OUTPUT_ROOT/app-debug-androidTest.apk"

printf 'Android driver APKs staged in %s\n' "$OUTPUT_ROOT"
printf 'Use them with APPOLO_ANDROID_DRIVER_APK=%s APPOLO_ANDROID_TEST_APK=%s\n' \
  "$OUTPUT_ROOT/app-debug.apk" "$OUTPUT_ROOT/app-debug-androidTest.apk"
