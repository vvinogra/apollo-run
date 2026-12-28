// Written for apollo-run (Apache-2.0).

import Foundation

/// XCTest takes a touch where the screen has it, as the device is built (portrait). The view tree gives
/// points as the app in front is drawn: in an app drawn turned, the two differ.
///
/// Free of UIKit and XCTest, so the tests build it with the host's swiftc
/// (packages/devices/src/test/ios-screen-point.test.ts, drivers/ios/unit-tests/screen-point).
enum ScreenPoint {
    /// `turned` is the app's UIInterfaceOrientation as a number; `size` is the app's, as it is drawn.
    static func native(_ point: CGPoint, size: CGSize, turned: Int) -> CGPoint {
        switch turned {
        case 2: return CGPoint(x: size.width - point.x, y: size.height - point.y)  // portrait, upside down
        case 3: return CGPoint(x: size.height - point.y, y: point.x)  // landscape right
        case 4: return CGPoint(x: point.y, y: size.width - point.x)  // landscape left
        default: return point
        }
    }
}
