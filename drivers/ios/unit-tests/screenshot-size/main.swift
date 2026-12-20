// Written for apollo-run (Apache-2.0). Not part of the driver: a command-line front for the
// driver's screenshot size rule, so it can be tested without Xcode or a simulator.
//
// For each "<width>x<height>" argument (a captured image, in pixels) it prints the size the
// driver sends, as "<width>x<height>". packages/devices/src/test/ios-screenshot-size.test.ts
// builds it with the host's swiftc and checks a table of screens. By hand:
//
//   swiftc drivers/ios/apollo-ios-test/ScreenshotScaling.swift drivers/ios/unit-tests/screenshot-size/main.swift -o /tmp/screenshot-size
//   /tmp/screenshot-size 1179x2556        # prints 723x1568

for argument in CommandLine.arguments.dropFirst() {
    let edges = argument.split(separator: "x", omittingEmptySubsequences: false).map { Int($0) }
    guard edges.count == 2, let width = edges[0], let height = edges[1] else {
        fatalError("not <width>x<height>: \(argument)")
    }
    let size = ScreenshotSize.scaled(width: width, height: height)
    print("\(size.width)x\(size.height)")
}
