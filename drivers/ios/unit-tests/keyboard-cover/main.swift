// Written for apollo-run (Apache-2.0).
//
// Front end for KeyboardCover (apollo-ios-test/KeyboardCover.swift), run on the host by
// packages/devices/src/test/ios-keyboard-cover.test.ts. Arguments: the screen's width and height,
// then one `id,parent,x,y,width,height[,keyboard]` for each element in document order.
// Prints the covered ids, space separated.

#if canImport(CoreGraphics)
import CoreGraphics
#endif
import Foundation

let args = Array(CommandLine.arguments.dropFirst())
guard args.count >= 2, let width = Double(args[0]), let height = Double(args[1]) else { exit(2) }

let elements: [CoverElement] = args.dropFirst(2).map { argument in
    let parts = argument.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
    let numbers = parts[2..<6].map { Double($0)! }
    return CoverElement(
        id: parts[0],
        parent: parts[1].isEmpty ? nil : parts[1],
        frame: CGRect(x: numbers[0], y: numbers[1], width: numbers[2], height: numbers[3]),
        isKeyboard: parts.count > 6 && parts[6] == "keyboard"
    )
}

print(KeyboardCover.covered(elements, screen: CGSize(width: width, height: height)).sorted().joined(separator: " "))
