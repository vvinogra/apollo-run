// Written for apollo-run (Apache-2.0). Test front end for ScreenPoint.swift:
// each group of 5 arguments (turned, width, height, x, y) prints "<x> <y>".

import Foundation

let numbers = CommandLine.arguments.dropFirst().compactMap { Int($0) }
for start in stride(from: 0, to: numbers.count, by: 5) {
    let point = ScreenPoint.native(
        CGPoint(x: Double(numbers[start + 3]), y: Double(numbers[start + 4])),
        size: CGSize(width: Double(numbers[start + 1]), height: Double(numbers[start + 2])),
        turned: numbers[start])
    print("\(Int(point.x)) \(Int(point.y))")
}
