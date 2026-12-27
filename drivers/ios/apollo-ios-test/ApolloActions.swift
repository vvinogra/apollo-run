// Written for apollo-run (Apache-2.0). Gestures and environment actions for the
// XCUITest driver; uses XCUITest public API only. Not compiled in CI yet (needs
// Xcode); see drivers/README.md.

import CoreLocation
import Foundation
import UIKit
import XCTest

@MainActor
enum ApolloActions {
    /// Set once GetHierarchy has returned a non-empty hierarchy.
    nonisolated static let hierarchyReady = AtomicFlag(false)

    /// Locale requested through SetLocale; passed to apps launched afterwards.
    static var pendingLocale: String?
    /// What the appearance and orientation were before this runner first changed them.
    static var appearanceBefore: XCUIDevice.Appearance?
    static var orientationBefore: UIDeviceOrientation?

    static func foregroundApp() -> XCUIApplication {
        XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds)
            ?? XCViewHierarchyManager.springboardApplication
    }

    static func foregroundBundleId() -> String? {
        XCViewHierarchyManager.availableAppIds.first { XCUIApplication(bundleIdentifier: $0).state == .runningForeground }
    }

    private static func coordinate(_ app: XCUIApplication, _ point: CGPoint) -> XCUICoordinate? {
        let size = app.frame.size
        guard size.width > 0, size.height > 0,
              point.x >= 0, point.y >= 0, point.x < size.width, point.y < size.height else { return nil }
        return app.coordinate(withNormalizedOffset: CGVector(dx: point.x / size.width, dy: point.y / size.height))
    }

    static func longPress(at point: CGPoint, durationMs: Int) -> Bool {
        let app = foregroundApp()
        guard let c = coordinate(app, point) else { return false }
        c.press(forDuration: Double(durationMs) / 1000.0)
        return true
    }

    /// Press and hold at `from` so the item is picked up, then drag to `to` and release.
    static func drag(from: CGPoint, to: CGPoint, durationMs: Int, holdMs: Int) -> Bool {
        let app = foregroundApp()
        guard let start = coordinate(app, from), let end = coordinate(app, to) else { return false }
        let distance = hypot(to.x - from.x, to.y - from.y)
        let velocity = distance / CGFloat(max(0.1, Double(durationMs) / 1000.0))
        start.press(forDuration: Double(holdMs) / 1000.0, thenDragTo: end,
                    withVelocity: XCUIGestureVelocity(velocity), thenHoldForDuration: 0.15)
        return true
    }

    /// XCUITest pinches an element, not a point: use the deepest common zoomable
    /// element containing `center`, falling back to the window.
    static func pinch(center: CGPoint, scale: Double, durationMs: Int) -> Bool {
        guard scale > 0, scale.isFinite else { return false }
        let app = foregroundApp()
        let candidates: [XCUIElementQuery] = [
            app.descendants(matching: .map), app.descendants(matching: .webView),
            app.descendants(matching: .image), app.descendants(matching: .scrollView),
        ]
        var target: XCUIElement = app.windows.firstMatch.exists ? app.windows.firstMatch : app
        search: for query in candidates {
            for element in query.allElementsBoundByIndex where element.exists && element.frame.contains(center) {
                target = element
                break search
            }
        }
        let s = min(max(scale, 0.1), 10.0)
        // Velocity is in scale factor per second; its sign must match the direction.
        let seconds = max(0.1, Double(durationMs) / 1000.0)
        let velocity = s >= 1 ? max(0.5, (s - 1) / seconds) : -max(0.5, (1 - s) / seconds)
        target.pinch(withScale: CGFloat(s), velocity: CGFloat(velocity))
        return true
    }

    /// Only keys whose sole effect is dismissing the keyboard are pressed.
    /// Return/Done can submit a form and a drag can scroll or move content, so
    /// neither is used: when no dismiss key exists this reports failure and
    /// leaves the app untouched.
    static func hideKeyboard() -> (Bool, String) {
        let app = foregroundApp()
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists else { return (true, "") }
        for label in ["Hide keyboard", "Dismiss keyboard", "Dismiss"] {
            let key = keyboard.buttons[label]
            if key.exists && key.isHittable {
                key.tap()
                if keyboard.waitForNonExistence(timeout: 1.0) { return (true, "") }
            }
        }
        return (false, "keyboard has no dismiss key; not pressing Return or dragging, which could change the app")
    }

    static func openDeepLink(_ urlString: String) -> (Bool, String) {
        guard let url = URL(string: urlString) else { return (false, "invalid URL: \(urlString)") }
        if #available(iOS 16.4, *) {
            XCUIDevice.shared.system.open(url)
            return (true, "")
        }
        return (false, "OpenDeepLink needs iOS 16.4+; the host uses `simctl openurl` instead")
    }

    static func setAppearance(dark: Bool) -> (Bool, String) {
        if #available(iOS 17.0, *) {
            if appearanceBefore == nil { appearanceBefore = XCUIDevice.shared.appearance }
            XCUIDevice.shared.appearance = dark ? .dark : .light
            return (true, "")
        }
        return (false, "SetAppearance needs iOS 17+; the host uses `simctl ui appearance` instead")
    }

    static func restoreAppearance() -> (Bool, String) {
        guard let before = appearanceBefore else { return (true, "") }
        guard #available(iOS 17.0, *), before != .unspecified else {
            return (false, "the appearance from before is not known")
        }
        XCUIDevice.shared.appearance = before
        return (true, "")
    }

    /// Simulated device location for every app (XCUIDevice.location, iOS 16.4+; the runner
    /// targets 18). Works on real devices too, where the host has no simctl. It lasts until
    /// the runner stops.
    static func setLocation(latitude: Double, longitude: Double) -> (Bool, String) {
        guard latitude.isFinite, longitude.isFinite, abs(latitude) <= 90, abs(longitude) <= 180 else {
            return (false, "SetLocation: coordinates out of range: \(latitude),\(longitude)")
        }
        XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: latitude, longitude: longitude))
        return (true, "")
    }

    /// `-AppleLanguages (de-DE)` / `-AppleLocale de_DE` launch arguments for the pending locale.
    static func localeLaunchArguments() -> [String] {
        guard let locale = pendingLocale, !locale.isEmpty else { return [] }
        let tag = locale.replacingOccurrences(of: "_", with: "-")
        return ["-AppleLanguages", "(\(tag))", "-AppleLocale", tag.replacingOccurrences(of: "-", with: "_")]
    }
}
