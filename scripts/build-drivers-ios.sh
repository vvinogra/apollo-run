#!/usr/bin/env bash
# Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
# Modified by appolo-run: Swift gRPC code is generated from proto/appolo/driver.proto
# before the build instead of being committed, so it can never drift from the proto.
#
# Builds the iOS XCUITest driver for the simulator.
# Needs: macOS, Xcode 16+, protoc, protoc-gen-swift (swift-protobuf 1.33.x) and
# protoc-gen-grpc-swift-2 (grpc-swift-protobuf 2.1.x), e.g.
#   brew install protobuf swift-protobuf
#   (protoc-gen-grpc-swift-2 is built from https://github.com/grpc/grpc-swift-protobuf)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IOS_ROOT="$REPO_ROOT/drivers/ios"
PROJECT_PATH="$IOS_ROOT/appolo-ios.xcodeproj"
DERIVED_DATA_PATH="$IOS_ROOT/.derived-data"
PRODUCTS_PATH="$DERIVED_DATA_PATH/Build/Products/Debug-iphonesimulator"
GENERATED="$IOS_ROOT/appolo-ios-test/Generated"
OUTPUT_ROOT="$REPO_ROOT/resources/ios"

for tool in protoc protoc-gen-swift protoc-gen-grpc-swift-2 xcodebuild; do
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
printf 'iOS runner staged in %s\n' "$OUTPUT_ROOT"
printf 'Use it with APPOLO_IOS_RUNNER_APP=%s\n' "$OUTPUT_ROOT/appolo-ios-test-Runner.app"
