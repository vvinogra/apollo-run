#!/usr/bin/env bash
# Modified by apollo-run: Swift gRPC code is generated from proto/apollo/driver.proto
# before the build instead of being committed, so it can never drift from the proto;
# a SHA-256 manifest of the runner bundle is written for the host's install check.
#
# Builds the iOS XCUITest driver.
#   scripts/build-drivers-ios.sh                      simulator build (unsigned)
#   scripts/build-drivers-ios.sh --universal          simulator build for Apple silicon and Intel Macs,
#                                                     optimized and stripped (what the npm package ships)
#   scripts/build-drivers-ios.sh --device             signed build for real devices; needs
#                                                     APOLLO_IOS_TEAM_ID (your Apple team id)
#   scripts/build-drivers-ios.sh --device --unsigned  device build without signing (CI compile check)
# Optional, --device only: APOLLO_IOS_BUNDLE_ID_PREFIX (default app.apollo) when your team
# cannot use the app.apollo.* bundle ids; APOLLO_IOS_ASC_KEY_PATH, APOLLO_IOS_ASC_KEY_ID and
# APOLLO_IOS_ASC_KEY_ISSUER_ID (an App Store Connect API key) for provisioning without an
# Xcode account signed in. See docs/ios-real-devices.md. No signing material is stored here.
# Needs: macOS, Xcode 16+, protoc (e.g. brew install protobuf), and protoc-gen-swift and
# protoc-gen-grpc-swift-2 at the versions Package.resolved pins (swift-protobuf 1.33.x and
# grpc-swift-protobuf 2.1.x). Homebrew's swift-protobuf may be newer: the script checks, and
# prints how to build both.
set -euo pipefail

MODE=simulator
SIGN=yes
UNIVERSAL=no
for arg in "$@"; do
  case "$arg" in
    --device) MODE=device ;;
    --unsigned) SIGN=no ;;
    --universal) UNIVERSAL=yes ;;
    *) printf 'unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
done
if [[ "$UNIVERSAL" == yes && "$MODE" != simulator ]]; then
  printf -- '--universal only applies to simulator builds\n' >&2; exit 2
fi
if [[ "$SIGN" == no && "$MODE" != device ]]; then
  printf -- '--unsigned only applies to --device (simulator builds are always unsigned)\n' >&2; exit 2
fi
if [[ "$MODE" != device && -n "${APOLLO_IOS_BUNDLE_ID_PREFIX:-}" ]]; then
  printf 'APOLLO_IOS_BUNDLE_ID_PREFIX only applies to --device (the simulator runner keeps app.apollo.*)\n' >&2; exit 2
fi
BUNDLE_PREFIX="${APOLLO_IOS_BUNDLE_ID_PREFIX:-app.apollo}"
if [[ ! "$BUNDLE_PREFIX" =~ ^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9-]+)+$ ]]; then
  printf 'APOLLO_IOS_BUNDLE_ID_PREFIX must look like com.example.apollo, got: %s\n' "$BUNDLE_PREFIX" >&2; exit 2
fi
TEAM=""
if [[ "$MODE" == device && "$SIGN" == yes ]]; then
  TEAM="${APOLLO_IOS_TEAM_ID:-}"
  if [[ -z "$TEAM" ]]; then
    printf 'APOLLO_IOS_TEAM_ID is not set: a device build must be signed with your Apple development team.\n' >&2
    printf 'Find the 10-character team id at developer.apple.com/account (Membership details), or as the OU of your Apple Development certificate; see docs/ios-real-devices.md.\n' >&2
    exit 2
  fi
  if [[ ! "$TEAM" =~ ^[A-Z0-9]{10}$ ]]; then
    printf 'APOLLO_IOS_TEAM_ID must be the 10-character team id (letters and digits), got: %s\n' "$TEAM" >&2; exit 2
  fi
fi
ASC_AUTH=()
ASC_PATH="${APOLLO_IOS_ASC_KEY_PATH:-}"; ASC_ID="${APOLLO_IOS_ASC_KEY_ID:-}"; ASC_ISSUER="${APOLLO_IOS_ASC_KEY_ISSUER_ID:-}"
if [[ -n "$ASC_PATH$ASC_ID$ASC_ISSUER" ]]; then
  if [[ "$MODE" != device || "$SIGN" != yes ]]; then
    printf 'APOLLO_IOS_ASC_KEY_* only apply to a signed --device build\n' >&2; exit 2
  fi
  if [[ -z "$ASC_PATH" || -z "$ASC_ID" || -z "$ASC_ISSUER" ]]; then
    printf 'set all of APOLLO_IOS_ASC_KEY_PATH, APOLLO_IOS_ASC_KEY_ID and APOLLO_IOS_ASC_KEY_ISSUER_ID, or none\n' >&2; exit 2
  fi
  if [[ ! "$ASC_ID" =~ ^[A-Z0-9]{10}$ ]]; then
    printf 'APOLLO_IOS_ASC_KEY_ID must be the 10-character key id, got: %s\n' "$ASC_ID" >&2; exit 2
  fi
  if [[ ! "$ASC_ISSUER" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    printf 'APOLLO_IOS_ASC_KEY_ISSUER_ID must be a UUID, got: %s\n' "$ASC_ISSUER" >&2; exit 2
  fi
  if [[ ! -f "$ASC_PATH" ]]; then
    printf 'APOLLO_IOS_ASC_KEY_PATH is not a file: %s\n' "$ASC_PATH" >&2; exit 2
  fi
  ASC_AUTH=(-authenticationKeyPath "$ASC_PATH" -authenticationKeyID "$ASC_ID" -authenticationKeyIssuerID "$ASC_ISSUER")
fi

# Writes apollo-checksums.json (artifact file name -> SHA-256) into a directory.
# The host refuses to install a helper whose hash differs. A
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
const file = join(dir, 'apollo-checksums.json');
const manifest = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
for (const a of artifacts) manifest[basename(a)] = hash(a);
writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
JS
)

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IOS_ROOT="$REPO_ROOT/drivers/ios"
PROJECT_PATH="$IOS_ROOT/apollo-ios.xcodeproj"
DERIVED_DATA_PATH="$IOS_ROOT/.derived-data"
PRODUCTS_PATH="$DERIVED_DATA_PATH/Build/Products/Debug-iphonesimulator"
GENERATED="$IOS_ROOT/apollo-ios-test/Generated"
OUTPUT_ROOT="$REPO_ROOT/resources/ios"

for tool in protoc protoc-gen-swift protoc-gen-grpc-swift-2 xcodebuild node; do
  command -v "$tool" >/dev/null 2>&1 || { printf 'missing tool: %s\n' "$tool" >&2; exit 1; }
done

# The generated Swift has to match the runtime libraries the Xcode project pins: a newer generator
# writes code they cannot compile, with no hint why. Same major.minor as the pin is needed;
# APOLLO_IOS_ANY_CODEGEN=1 builds with whatever is installed.
RESOLVED="$IOS_ROOT/apollo-ios.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved"
pinned() {
  node -e '
const { pins } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const version = pins.find((pin) => pin.identity === process.argv[2])?.state.version;
if (!version) process.exit(1);
process.stdout.write(version);
' "$RESOLVED" "$1" || { printf 'no %s version pinned in %s\n' "$1" "$RESOLVED" >&2; exit 1; }
}
if [[ "${APOLLO_IOS_ANY_CODEGEN:-}" != 1 ]]; then
  SWIFT_PROTOBUF_PIN="$(pinned swift-protobuf)"
  GRPC_SWIFT_PROTOBUF_PIN="$(pinned grpc-swift-protobuf)"
  for pair in "protoc-gen-swift $SWIFT_PROTOBUF_PIN" "protoc-gen-grpc-swift-2 $GRPC_SWIFT_PROTOBUF_PIN"; do
    read -r tool want <<<"$pair"
    have="$("$tool" --version </dev/null 2>/dev/null | awk 'NR == 1 { print $NF }')" || have=""
    [[ "${have%.*}" == "${want%.*}" ]] && continue
    printf '%s is %s, and the driver needs %s.x (Package.resolved pins %s): its generated code would not compile.\n' \
      "$tool" "${have:-of an unknown version}" "${want%.*}" "$want" >&2
    cat >&2 <<HINT
Build the pinned generators, then put both .build/release directories first on PATH:
  git clone --depth 1 --recurse-submodules --shallow-submodules --branch $SWIFT_PROTOBUF_PIN https://github.com/apple/swift-protobuf.git
  swift build -c release --package-path swift-protobuf --product protoc-gen-swift
  git clone --depth 1 --branch $GRPC_SWIFT_PROTOBUF_PIN https://github.com/grpc/grpc-swift-protobuf.git
  cp "$RESOLVED" grpc-swift-protobuf/Package.resolved
  swift build -c release --package-path grpc-swift-protobuf --product protoc-gen-grpc-swift-2
APOLLO_IOS_ANY_CODEGEN=1 skips this check.
HINT
    exit 1
  done
fi

rm -rf "$GENERATED"
mkdir -p "$GENERATED"
protoc \
  --proto_path="$REPO_ROOT/proto" \
  --swift_out="$GENERATED" --swift_opt=Visibility=Public \
  --grpc-swift-2_out="$GENERATED" --grpc-swift-2_opt=Visibility=Public,Client=false,Server=true \
  "$REPO_ROOT/proto/apollo/driver.proto"
# Xcode project expects Generated/apollo/driver.pb.swift and driver.grpc.swift.
test -f "$GENERATED/apollo/driver.pb.swift"
test -f "$GENERATED/apollo/driver.grpc.swift"
# A plugin built against a newer grpc-swift-2 than the driver pins prints the same version, and writes
# a `type:` argument the pinned runtime does not have.
if [[ "${APOLLO_IOS_ANY_CODEGEN:-}" != 1 ]] && grep -qE '^[[:space:]]*type: \.' "$GENERATED/apollo/driver.grpc.swift"; then
  cat >&2 <<HINT
protoc-gen-grpc-swift-2 was built against a newer grpc-swift-2 than the driver pins: the generated code would not compile.
Build it again with the driver's versions (from an empty .build: SwiftPM cannot take an old one back to them):
  rm -rf grpc-swift-protobuf/.build
  cp "$RESOLVED" grpc-swift-protobuf/Package.resolved
  swift build -c release --package-path grpc-swift-protobuf --product protoc-gen-grpc-swift-2
HINT
  exit 1
fi

# Xcode 27 and later, on top of the project's settings (Xcode 16, as in CI, gets none of these):
# - swift-async-algorithms 1.1.1 (pinned by the gRPC packages) fails Swift 6 region isolation
#   checks there ("returning 'result' as a 'sending' result risks causing data races"). The fixed
#   releases need swift-tools-version 6.2, which Xcode 16 cannot read, so that one package builds in
#   Swift 5 mode instead. SWIFT_VERSION keyed on PROJECT_NAME keeps every other target, apollo's
#   included, at its own language mode ($(inherited)).
# - build-for-testing no longer copies XCTest and its frameworks into the UI test runner (xcodebuild
#   test adds them with DYLD_FRAMEWORK_PATH instead). apollo-run launches the runner itself, so it
#   needs them inside: SKIP_COPYING_TEST_FRAMEWORKS=NO.
XCODE_MAJOR="$(xcodebuild -version | awk 'NR == 1 { split($2, v, "."); print v[1] }')"
XCODE_SETTINGS=()
if [[ "$XCODE_MAJOR" =~ ^[0-9]+$ ]] && (( XCODE_MAJOR >= 27 )); then
  XCODE_SETTINGS=(
    'SWIFT_VERSION=$(__APOLLO_SWIFT_VERSION_$(PROJECT_NAME:c99extidentifier):default=$(inherited))'
    __APOLLO_SWIFT_VERSION_swift_async_algorithms=5
    SKIP_COPYING_TEST_FRAMEWORKS=NO
  )
fi

if [[ "$MODE" == device ]]; then
  # Unsigned builds go elsewhere: the host picks up .derived-data-device, and an
  # unsigned runner there would pass its checks and fail late on the device.
  DEVICE_DERIVED="$IOS_ROOT/.derived-data-device"
  [[ "$SIGN" == yes ]] || DEVICE_DERIVED="$IOS_ROOT/.derived-data-device-unsigned"
  DEVICE_PRODUCTS="$DEVICE_DERIVED/Build/Products"
  rm -rf "$DEVICE_DERIVED"
  SIGNING=(CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="")
  PROVISIONING=()
  if [[ "$SIGN" == yes ]]; then
    # Command-line settings override the project's (unsigned, manual) target settings.
    SIGNING=(CODE_SIGNING_ALLOWED=YES CODE_SIGNING_REQUIRED=YES CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM="$TEAM")
    PROVISIONING=(-allowProvisioningUpdates ${ASC_AUTH[@]+"${ASC_AUTH[@]}"})
  fi
  xcodebuild \
    -project "$PROJECT_PATH" \
    -scheme apollo-ios \
    -configuration Debug \
    -sdk iphoneos \
    -destination 'generic/platform=iOS' \
    -derivedDataPath "$DEVICE_DERIVED" \
    ${PROVISIONING[@]+"${PROVISIONING[@]}"} \
    APOLLO_BUNDLE_ID_PREFIX="$BUNDLE_PREFIX" \
    "${SIGNING[@]}" \
    ${XCODE_SETTINGS[@]+"${XCODE_SETTINGS[@]}"} \
    build-for-testing
  RUNNER_PATH="$DEVICE_PRODUCTS/Debug-iphoneos/apollo-ios-test-Runner.app"
  [[ -d "$RUNNER_PATH" ]] || { printf 'Expected bundle not found: %s\n' "$RUNNER_PATH" >&2; exit 1; }
  shopt -s nullglob
  XCTESTRUNS=("$DEVICE_PRODUCTS"/*.xctestrun)
  shopt -u nullglob
  [[ ${#XCTESTRUNS[@]} -eq 1 ]] || { printf 'Expected one .xctestrun in %s, found %d\n' "$DEVICE_PRODUCTS" "${#XCTESTRUNS[@]}" >&2; exit 1; }
  if [[ "$SIGN" == no ]]; then
    printf 'iOS device runner compiled (unsigned, not usable on a device): %s\n' "${XCTESTRUNS[0]}"
    exit 0
  fi
  # Sidecar checksum: catches a runner that changed or got corrupted after this build
  # (it cannot be pinned in the repo, because every team signs its own runner).
  rm -f "$DEVICE_PRODUCTS/Debug-iphoneos/apollo-checksums.json"
  write_checksums "$DEVICE_PRODUCTS/Debug-iphoneos" "$RUNNER_PATH"
  printf 'iOS device runner built: %s\n' "${XCTESTRUNS[0]}"
  printf 'apollo-run finds it there; or set APOLLO_IOS_DEVICE_XCTESTRUN=%s\n' "${XCTESTRUNS[0]}"
  exit 0
fi

ARCH_SETTINGS=()
# The shipped runner: both slices, optimized, dead code and symbols stripped (a Debug test bundle
# with gRPC and SwiftNIO is ~150 MB; Xcode strips and then signs, so the bundle stays valid).
if [[ "$UNIVERSAL" == yes ]]; then
  ARCH_SETTINGS=(ONLY_ACTIVE_ARCH=NO "ARCHS=arm64 x86_64"
    SWIFT_OPTIMIZATION_LEVEL=-O SWIFT_COMPILATION_MODE=wholemodule GCC_OPTIMIZATION_LEVEL=s
    ENABLE_TESTABILITY=NO DEAD_CODE_STRIPPING=YES
    DEPLOYMENT_POSTPROCESSING=YES STRIP_INSTALLED_PRODUCT=YES COPY_PHASE_STRIP=YES STRIP_STYLE=non-global)
fi
rm -rf "$DERIVED_DATA_PATH"
xcodebuild \
  -project "$PROJECT_PATH" \
  -scheme apollo-ios \
  -configuration Debug \
  -sdk iphonesimulator \
  -derivedDataPath "$DERIVED_DATA_PATH" \
  ${ARCH_SETTINGS[@]+"${ARCH_SETTINGS[@]}"} \
  ${XCODE_SETTINGS[@]+"${XCODE_SETTINGS[@]}"} \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  build-for-testing

APP_PATH="$PRODUCTS_PATH/apollo-ios.app"
RUNNER_PATH="$PRODUCTS_PATH/apollo-ios-test-Runner.app"
for p in "$APP_PATH" "$RUNNER_PATH"; do
  [[ -d "$p" ]] || { printf 'Expected bundle not found: %s\n' "$p" >&2; exit 1; }
done
# The runner is launched without xcodebuild, so XCTest must be inside it (see XCODE_SETTINGS).
[[ -d "$RUNNER_PATH/Frameworks/XCTest.framework" ]] || {
  printf 'XCTest.framework is missing from %s/Frameworks: the runner would not launch\n' "$RUNNER_PATH" >&2; exit 1; }
# Xcode's runner template has no launch screen, and without one XCTest cannot put the runner in the
# background on an iPad ("Failed to background test runner"), so it never starts. Its signature, if
# any, does not cover Info.plist.
plutil -replace UILaunchScreen -xml '<dict/>' "$RUNNER_PATH/Info.plist"
# iPadOS also remembers, per bundle id, the window a runner first had: a simulator that ran one without
# the launch screen keeps failing until erased. An id of its own starts fresh there.
# (IOS_SIMULATOR_RUNNER_BUNDLE_ID in IosSimulatorDriver.ts.)
plutil -replace CFBundleIdentifier -string app.apollo.iosUITests.simrunner.xctrunner "$RUNNER_PATH/Info.plist"

mkdir -p "$OUTPUT_ROOT"
rm -rf "$OUTPUT_ROOT/apollo-ios-test-Runner.app"
cp -R "$RUNNER_PATH" "$OUTPUT_ROOT/"

# Pin the runner bundle's tree hash next to both copies the host may install from.
rm -f "$PRODUCTS_PATH/apollo-checksums.json" "$OUTPUT_ROOT/apollo-checksums.json"
write_checksums "$PRODUCTS_PATH" "$RUNNER_PATH"
write_checksums "$OUTPUT_ROOT" "$OUTPUT_ROOT/apollo-ios-test-Runner.app"
printf 'iOS runner staged in %s\n' "$OUTPUT_ROOT"
printf 'Use it with APOLLO_IOS_RUNNER_APP=%s\n' "$OUTPUT_ROOT/apollo-ios-test-Runner.app"
