import Foundation

struct MessageBody {
  let text: String?
  let withdrawn: Bool

  /// `attributedBody` always holds the current text, so an edit's earlier versions are not read.
  init(_ body: UnsafeRawBufferPointer, summary: UnsafeRawBufferPointer) {
    withdrawn = Self.unsent(summary)
    text = withdrawn ? nil : Self.string(body)
  }

  /// NSArchiver's typed stream names each type once, so the first `+` starts the message's text:
  /// a length, then that many bytes of UTF-8.
  private static func string(_ stream: UnsafeRawBufferPointer) -> String? {
    let marker: [UInt8] = [0x84, 1, UInt8(ascii: "+")]
    guard let base = stream.baseAddress,
      let found = memmem(base, stream.count, marker, marker.count)
    else { return nil }
    var rest = stream[(UnsafeRawPointer(found) - base + marker.count)...]
    guard let first = rest.popFirst() else { return nil }
    var length = Int(first)
    if first >= 0x80 {
      // A longer length follows its tag, little-endian.
      let width = first == 0x81 ? 2 : first == 0x82 ? 4 : 0
      guard width > 0, rest.count >= width else { return nil }
      length = rest.prefix(width).reversed().reduce(0) { $0 << 8 | Int($1) }
      rest = rest.dropFirst(width)
    }
    guard rest.count >= length else { return nil }
    return String(decoding: rest.prefix(length), as: UTF8.self)
  }

  /// `otr` has the parts the message was sent with, and `rp` the ones since unsent.
  private static func unsent(_ summary: UnsafeRawBufferPointer) -> Bool {
    guard !summary.isEmpty,
      let info = try? PropertyListSerialization.propertyList(from: Data(summary), format: nil)
        as? [String: Any],
      let parts = info["otr"] as? [String: Any], let unsent = info["rp"] as? [Int]
    else { return false }
    return !parts.isEmpty && parts.keys.allSatisfy { Int($0).map(unsent.contains) == true }
  }
}

/// Stands in for each class in a link's keyed archive: the wrapper, its metadata and the image.
/// The archive decodes on demand, so the keys that are not asked for cost nothing.
final class LinkArchive: NSObject, NSSecureCoding {
  static let supportsSecureCoding = true
  let metadata: LinkArchive?
  let url: URL?
  let title: String?
  let summary: String?
  /// The image's place among the message's payload files.
  let image: Int?

  static func decode(_ bytes: UnsafeRawBufferPointer) -> LinkArchive? {
    guard !bytes.isEmpty, let archive = try? NSKeyedUnarchiver(forReadingFrom: Data(bytes))
    else { return nil }
    archive.decodingFailurePolicy = .setErrorAndReturn
    for name in [
      "RichLink", "LPSharingMetadataWrapper", "LPLinkMetadata",
      "RichLinkImageAttachmentSubstitute", "LPImage",
    ] {
      archive.setClass(LinkArchive.self, forClassName: name)
    }
    return archive.decodeObject(of: LinkArchive.self, forKey: NSKeyedArchiveRootObjectKey)?.metadata
  }

  init?(coder: NSCoder) {
    func nested(_ key: String) -> LinkArchive? {
      coder.containsValue(forKey: key) ? coder.decodeObject(of: LinkArchive.self, forKey: key) : nil
    }
    func string(_ key: String) -> String? {
      coder.decodeObject(of: NSString.self, forKey: key) as String?
    }
    metadata = nested("richLinkMetadata") ?? nested("metadata")
    url = (coder.decodeObject(of: NSURL.self, forKey: "originalURL")
      ?? coder.decodeObject(of: NSURL.self, forKey: "URL")) as URL?
    title = string("title")
    summary = string("summary")
    let index = "richLinkImageAttachmentSubstituteIndex"
    image = coder.containsValue(forKey: index)
      ? coder.decodeInteger(forKey: index) : nested("image")?.image
  }

  func encode(with coder: NSCoder) {}
}

/// A card that an app put into a message.
struct MessageCard {
  let text: String
  /// Where it leads, if that is on the web.
  let url: URL?

  init(_ app: String, payload: UnsafeRawBufferPointer) {
    let classes = [
      NSDictionary.self, NSArray.self, NSString.self, NSNumber.self, NSData.self, NSURL.self,
      NSUUID.self, NSDate.self, NSNull.self,
    ]
    let card =
      (try? NSKeyedUnarchiver.unarchivedObject(ofClasses: classes, from: Data(payload)))
      as? [String: Any] ?? [:]
    let labels = card["userInfo"] as? [String: Any]
    let name = card["an"] as? String ?? ""
    let words =
      [card["ldtext"], labels?["caption"], labels?["subcaption"]].lazy
      .compactMap { $0 as? String }.first { !$0.isEmpty } ?? ""
    url = (card["URL"] as? URL).flatMap { ["http", "https"].contains($0.scheme) ? $0 : nil }
    text =
      switch app {
      case "com.apple.DigitalTouchBalloonProvider": "Digital Touch"
      case "com.apple.Handwriting.HandwritingProvider": "✍️"
      default:
        [words.localizedCaseInsensitiveContains(name) ? "" : name, words]
          .filter { !$0.isEmpty }.joined(separator: " · ")
      }
  }
}
