import Foundation
import ImageIO
import LinkPresentation
import UniformTypeIdentifiers

// A device-local preview. The original text is the only thing sent to Messages.
enum MessageLink {
  @MainActor static func preview(_ text: String) async -> [String: String]? {
    guard let url = URL(string: text), ["https", "http"].contains(url.scheme?.lowercased()),
      url.host != nil, url.user == nil, url.password == nil
    else { return nil }
    let provider = LPMetadataProvider()
    provider.timeout = 8
    guard let metadata = try? await provider.startFetchingMetadata(for: url) else { return nil }
    var result: [String: String] = [:]
    if let title = metadata.title, !title.isEmpty { result["title"] = String(title.prefix(512)) }
    if let image = metadata.imageProvider {
      result["image"] = await withCheckedContinuation { continuation in
        image.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
          continuation.resume(returning: data.flatMap(thumbnail))
        }
      }
    }
    return result.isEmpty ? nil : result
  }

  private static func thumbnail(_ data: Data) -> String? {
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: 640,
    ]
    let bytes = NSMutableData()
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
      let output = CGImageDestinationCreateWithData(bytes, UTType.jpeg.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(output, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
    guard CGImageDestinationFinalize(output) else { return nil }
    return "data:image/jpeg;base64," + bytes.base64EncodedString()
  }
}
