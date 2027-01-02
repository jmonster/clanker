import ExpoModulesCore
import UIKit

/// Covers part of a list whose rows must not be pressed there. A touch goes to the scroll view
/// under it instead of the row, so the list still scrolls.
final class T3PressGuardView: ExpoView {
  private var isLookingUnder = false

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isLookingUnder, let superview, self.point(inside: point, with: event) else { return nil }
    isLookingUnder = true
    defer { isLookingUnder = false }
    var under = superview.hitTest(convert(point, to: superview), with: event)
    while let view = under, !(view is UIScrollView) { under = view.superview }
    return under ?? self
  }
}
