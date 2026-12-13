#!/usr/bin/env bash
# Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
# Modified by appolo-run: Swift gRPC code is generated from proto/appolo/driver.proto
# before the build instead of being committed, so it can never drift from the proto;
# a SHA-256 manifest of the runner bundle is written for the host's install check.
#
# Builds the iOS XCUITest driver for the simulator.
# Needs: macOS, Xcode 16+, protoc, protoc-gen-swift (swift-protobuf 1.33.x) and
# protoc-gen-grpc-swift-2 (grpc-swift-protobuf 2.1.x), e.g.
#   brew install protobuf swift-protobuf
#   (protoc-gen-grpc-swift-2 is built from https://github.com/grpc/grpc-swift-protobuf)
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
IOS_ROOT="$REPO_ROOT/drivers/ios"
PROJECT_PATH="$IOS_ROOT/appolo-ios.xcodeproj"
DERIVED_DATA_PATH="$IOS_ROOT/.derived-data"
PRODUCTS_PATH="$DERIVED_DATA_PATH/Build/Products/Debug-iphonesimulator"
GENERATED="$IOS_ROOT/appolo-ios-test/Generated"
OUTPUT_ROOT="$REPO_ROOT/resources/ios"

for tool in protoc protoc-gen-swift protoc-gen-grpc-swift-2 xcodebuild node; do
  command -v "$tool" >/dev/null 2>&1 || { printf 'missing tool: %s\n' "$tool" >&2; exit 1; }
done

rm -rf "$GENERATED"
mkdir -p "$GENERATED"
protoc \
  --proto_path="$REPO_ROOT/proto" \
  --swift_out="$GENERATED" --swift_opt=Visibility=Public \
  --grpc-swift-2_out="$GENERATED" --grpc-swift-2_opt=Visibility=Public,Client=false,Server=true \
  "$REPO_ROOT/proto/appolo/driver.proto"
# Xcode project expects Generated/appolo/driver.pb.swift and driver.grpc.swift.
test -f "$GENERATED/appolo/driver.pb.swift"
test -f "$GENERATED/appolo/driver.grpc.swift"

rm -rf "$DERIVED_DATA_PATH"
xcodebuild \
  -project "$PROJECT_PATH" \
  -scheme appolo-ios \
  -configuration Debug \
  -sdk iphonesimulator \
  -derivedDataPath "$DERIVED_DATA_PATH" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  build-for-testing

APP_PATH="$PRODUCTS_PATH/appolo-ios.app"
RUNNER_PATH="$PRODUCTS_PATH/appolo-ios-test-Runner.app"
for p in "$APP_PATH" "$RUNNER_PATH"; do
  [[ -d "$p" ]] || { printf 'Expected bundle not found: %s\n' "$p" >&2; exit 1; }
done

mkdir -p "$OUTPUT_ROOT"
rm -rf "$OUTPUT_ROOT/appolo-ios-test-Runner.app"
cp -R "$RUNNER_PATH" "$OUTPUT_ROOT/"

# Pin the runner bundle's tree hash next to both copies the host may install from.
rm -f "$PRODUCTS_PATH/appolo-checksums.json" "$OUTPUT_ROOT/appolo-checksums.json"
write_checksums "$PRODUCTS_PATH" "$RUNNER_PATH"
write_checksums "$OUTPUT_ROOT" "$OUTPUT_ROOT/appolo-ios-test-Runner.app"
printf 'iOS runner staged in %s\n' "$OUTPUT_ROOT"
printf 'Use it with APPOLO_IOS_RUNNER_APP=%s\n' "$OUTPUT_ROOT/appolo-ios-test-Runner.app"
