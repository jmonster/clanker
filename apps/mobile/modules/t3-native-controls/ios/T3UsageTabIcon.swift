import ExpoModulesCore
import UIKit

struct T3UsageGauge: Record {
  @Field var color: UIColor = .label
  /// The percentage used.
  @Field var used: Double = 0
}

/// The Usage tab's icon: a column for each limit that fills upward, and the chat's context below
/// them filling to the right.
enum T3UsageTabIcon {
  // The box of the other tab icons. At three pixels per point, as the tab bars are told.
  private static let side: CGFloat = 28
  private static let scale: CGFloat = 3
  private static let content = CGRect(x: 2, y: 3, width: 24, height: 22)
  private static let lineHeight: CGFloat = 3.5
  private static let lineGap: CGFloat = 2.5

  private static let uriStart = "data:image/png;base64,"

  static func image(at uri: String) -> UIImage? {
    Data(base64Encoded: String(uri.dropFirst(uriStart.count)))
      .flatMap { UIImage(data: $0, scale: scale) }?
      .withRenderingMode(.alwaysOriginal)
  }

  static func uri(limits: [T3UsageGauge], context: T3UsageGauge) -> String {
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    let png = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).pngData { _ in
      let line = CGRect(x: content.minX, y: content.maxY - lineHeight, width: content.width, height: lineHeight)
      draw(context, in: line, radius: lineHeight / 2) { CGRect(x: line.minX, y: line.minY, width: line.width * $0, height: line.height) }

      let slot = content.width / CGFloat(max(limits.count, 1))
      let width = min(6, slot * 0.7)
      let height = line.minY - lineGap - content.minY
      for (index, limit) in limits.enumerated() {
        let column = CGRect(x: content.minX + slot * (CGFloat(index) + 0.5) - width / 2, y: content.minY, width: width, height: height)
        draw(limit, in: column, radius: 1.5) { CGRect(x: column.minX, y: column.maxY - height * $0, width: width, height: height * $0) }
      }
    }
    return uriStart + png.base64EncodedString()
  }

  private static func draw(_ gauge: T3UsageGauge, in track: CGRect, radius: CGFloat, filled: (CGFloat) -> CGRect) {
    let shape = UIBezierPath(roundedRect: track, cornerRadius: radius)
    gauge.color.withAlphaComponent(0.25).setFill()
    shape.fill()
    guard let graphics = UIGraphicsGetCurrentContext(), gauge.used > 0 else { return }
    graphics.saveGState()
    // Clipping keeps the first percent inside the rounded end.
    shape.addClip()
    gauge.color.setFill()
    UIRectFill(filled(min(max(gauge.used / 100, 0.08), 1)))
    graphics.restoreGState()
  }
}
