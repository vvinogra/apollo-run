## Why
On Android every `launch_app` argument was dropped and the launch still succeeded (appolo-1vc). The host sent the type as `string`; the driver knows `String`, logged "Unsupported Type: null" and skipped the extra.

## What Changes
- Both drivers send the type as `String`.
- Android fails the launch for an unknown type or a value that is not its type, naming key and type.
- The sample app shows the intent extras it got, with an on-device test.

iOS already passed arguments as `-key value`; it is unchanged.

## Impact
- `packages/devices`, `drivers/android`, `drivers/android/sample`.
- Spec: `device-drivers`, new requirement "Launch arguments reach the app".
