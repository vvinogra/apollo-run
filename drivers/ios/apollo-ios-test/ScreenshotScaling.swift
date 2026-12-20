// Written for apollo-run (Apache-2.0). The size of the screenshots the XCUITest driver sends,
// and the one place where they are scaled and encoded.
//
// The size rule (`ScreenshotSize`) uses the Swift standard library only, so the host's `swiftc`
// can build it without an iOS SDK: packages/devices/src/test/ios-screenshot-size.test.ts does
// that and checks it against a table of screens.

/// The pixel size of a screenshot the driver sends.
///
/// `XCUIScreen.main.screenshot()` is the screen at its native resolution: 1179 x 2556 pixels on an
/// iPhone 16 (XCTest captures 1178 x 2556 of them on the iOS 18 simulator), three times the
/// 393 x 852 points every coordinate of the driver is in. Every screenshot goes to a model, which
/// bills by the image's size, and into the test's artifacts.
/// So the driver scales the image itself, with a rule that needs no setting (the Android driver
/// scales by a constant for the same reason).
///
/// The reported `screenWidth` / `screenHeight` stay in points. The image shows the whole screen,
/// so a position on it maps to the screen per axis: `x * screenWidth / imageWidth`.
enum ScreenshotSize {
    /// Longest edge of a sent screenshot, in pixels: the limit of the standard image tier of
    /// Anthropic's API (models before Claude 4.7 scale a larger image down to it). Newer models
    /// take up to 2576 pixels and bill every 28 x 28 pixel patch: the native iPhone 16 capture is
    /// 43 x 92 = 3956 image tokens there, the scaled one 26 x 56 = 1456.
    static let maxLongEdge = 1568

    /// The size to send for a capture of `width` x `height` pixels.
    ///
    /// A capture whose long edge is at most `maxLongEdge` is sent as it is. A larger one is scaled
    /// so that its long edge is exactly `maxLongEdge`; the other edge is scaled by the same factor
    /// and rounded to the nearest pixel (a half rounds up), never below 1. Integer arithmetic only,
    /// so the result is the same on every CPU.
    static func scaled(width: Int, height: Int, maxLongEdge: Int = ScreenshotSize.maxLongEdge) -> (width: Int, height: Int) {
        let longEdge = max(width, height)
        guard width > 0, height > 0, maxLongEdge > 0, longEdge > maxLongEdge else { return (width, height) }
        func scale(_ edge: Int) -> Int { max(1, (2 * edge * maxLongEdge + longEdge) / (2 * longEdge)) }
        return (scale(width), scale(height))
    }
}

#if canImport(UIKit)
import UIKit

/// Every screenshot the driver sends is encoded here, so they all follow `ScreenshotSize`.
enum ScreenshotEncoder {
    /// JPEG bytes of `image` at the size `ScreenshotSize.scaled` gives for its pixels, or nil when
    /// it cannot be encoded. `quality` is 0-100.
    ///
    /// The same capture always gives the same bytes: the host's stability check compares two
    /// consecutive screenshots byte for byte.
    @MainActor
    static func jpegData(from image: UIImage, quality: Int) -> Data? {
        let compression = CGFloat(Double(min(max(quality, 0), 100)) / 100.0)
        // `size` is in points and follows the image's orientation; times `scale` it is pixels.
        let width = Int((image.size.width * image.scale).rounded())
        let height = Int((image.size.height * image.scale).rounded())
        let target = ScreenshotSize.scaled(width: width, height: height)
        guard target.width != width || target.height != height else {
            return image.jpegData(compressionQuality: compression)
        }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1 // the sizes below are pixels, not points
        format.opaque = true // a screenshot has no transparency
        format.preferredRange = .standard // 8-bit sRGB, also from a wide-colour screen
        let size = CGSize(width: target.width, height: target.height)
        return UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: compression) { context in
            // Small text must stay readable at about 0.6 of its size.
            context.cgContext.interpolationQuality = .high
            image.draw(in: CGRect(origin: .zero, size: size))
        }
    }
}
#endif
