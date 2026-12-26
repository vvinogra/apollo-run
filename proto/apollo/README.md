# apollo.driver protocol

`driver.proto` is the wire contract between the host (`@apollo-run/devices`) and the
on-device drivers in `drivers/android` (Kotlin, gRPC-java lite) and
`drivers/ios` (Swift, grpc-swift 2). Its additions to the original
protocol:

| RPC | Purpose |
| --- | --- |
| `Drag` | press, hold, move, release (drag and drop) |
| `Pinch` | two-finger multi-touch zoom in/out around a point |
| `LongPress` | press and hold at a point |
| `EraseText.count` | delete N characters instead of the whole field |
| `SetOrientation` | explicit portrait/landscape |
| `OpenDeepLink` | open a URL inside the driver (iOS activates the target app) |
| `SetAppearance` | light/dark mode |
| `SetLocale` | device language/region |
| `SetPermissions` | grant/revoke runtime permissions for an app |
| `GetDriverInfo` | protocol version, capabilities, hierarchy readiness hint |

Rules:

- `PointPercent` values are fractions in 0.0..1.0. Drivers reject anything else.
- Never reuse a field tag; mark removed ones `reserved`. The TypeScript host loads the schema at runtime with `@grpc/proto-loader`, so a reused tag silently misdeserialises.
- Host-side code generation: none, the host loads this file at runtime. Android generates Java at build time through the Gradle protobuf plugin. iOS generates Swift with `protoc-gen-swift` and `protoc-gen-grpc-swift-2` in `scripts/build-drivers-ios.sh`.
