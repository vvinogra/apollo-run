## Why
A tap with `repeat: 2` should be a double tap. Both drivers ignored `TapRequest.repeat`; sending one request per tap fixed the count, but the gap between the taps is then a request round trip. On an iOS 26 simulator that is about 240 ms from lift to touch, close to the window a double-tap recogniser allows. On an Android emulator it is the opposite, a median of 23 ms: under the 40 ms `GestureDetector` requires, so 18 of 20 such pairs were not a double tap. Either way a test that double-taps to prove something happens only once passes on weak evidence.

## What Changes
- Both drivers make the taps of `TapRequest.repeat` themselves and advertise `tap_repeat`. A `TapRequest.delay` is waited between them. Without one, Android waits 80 ms and iOS touches again at the lift: XCTest drops idle time between two touches of one gesture, its own `doubleTap` included.
- The host sends one request to a driver with `tap_repeat`, and one request per tap to a driver without it, which would otherwise tap once and report success.

## Impact
- `proto/apollo/driver.proto` (comments only), `drivers/android`, `drivers/ios`, `packages/devices`.
- Spec: `device-drivers`, new requirement "Repeated taps".
