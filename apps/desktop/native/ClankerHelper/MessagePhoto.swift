import Foundation
import ImageIO
import UniformTypeIdentifiers

enum MessagePhoto: String {
  case thumbnail, preview

  func render(_ original: URL, attachment: Int64, cache: URL = .cachesDirectory) throws -> URL {
    let ext = original.pathExtension.lowercased()
    let needsConversion = ["heic", "heif", "tif", "tiff"].contains(ext)
    guard
      needsConversion
        || (self == .thumbnail && ["jpg", "jpeg", "png", "webp", "avif"].contains(ext))
    else { return original }

    var info = stat()
    guard stat(original.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else {
      throw AppleMessages.ReadError.inaccessible
    }
    let revision =
      "\(info.st_ino)-\(info.st_size)-\(info.st_mtimespec.tv_sec)-\(info.st_mtimespec.tv_nsec)"
    let folder = cache.appending(
      path: "\(Bundle.main.bundleIdentifier ?? "Clanker")/MessagePhotos/\(attachment % 32)")
    let files = FileManager.default
    try files.createDirectory(
      at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])

    // Each request runs in a new helper process. Lock one bucket for generation and eviction.
    let lock = open(folder.path, O_RDONLY | O_EXLOCK)
    guard lock >= 0 else { throw AppleMessages.ReadError.inaccessible }
    defer { close(lock) }
    let name = "\(attachment)-\(revision)-\(rawValue)"
    let destination = folder.appending(path: name + (ext == "png" ? ".png" : ".jpg"))
    if files.fileExists(atPath: destination.path) { return destination }

    guard
      let source = CGImageSourceCreateWithURL(
        original as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary)
    else { return original }
    let index = CGImageSourceGetPrimaryImageIndex(source)
    guard needsConversion || CGImageSourceGetCount(source) == 1,
      let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Int,
      let height = properties[kCGImagePropertyPixelHeight] as? Int,
      width > 0, height > 0, width <= 64_000_000 / height
    else { return original }
    let longest = max(width, height)
    if !needsConversion && longest <= 640 { return original }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: self == .thumbnail ? min(640, longest) : longest,
    ]
    let bytes = NSMutableData()
    let type: UTType = ext == "png" ? .png : .jpeg
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, index, options as CFDictionary),
      let output = CGImageDestinationCreateWithData(bytes, type.identifier as CFString, 1, nil)
    else { return original }
    CGImageDestinationAddImage(
      output, image,
      [
        kCGImageDestinationLossyCompressionQuality: self == .thumbnail ? 0.8 : 0.94
      ] as CFDictionary)
    guard CGImageDestinationFinalize(output) else { return original }
    try bytes.write(to: destination, options: .atomic)
    try? trim(folder, keeping: destination, size: bytes.length)
    return destination
  }

  // 32 buckets of 16 MiB bound both disk use and the work on a cache miss.
  private func trim(_ folder: URL, keeping current: URL, size: Int) throws {
    let keys: Set<URLResourceKey> = [.fileSizeKey, .contentAccessDateKey]
    let files = FileManager.default
    let entries = try files.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys))
    var remaining = 16 * 1024 * 1024 - size
    let previous = try entries.filter { $0 != current }.map { url in
      let values = try url.resourceValues(forKeys: keys)
      return (url, values.fileSize ?? 0, values.contentAccessDate ?? .distantPast)
    }
    for (url, length, _) in previous.sorted(by: { $0.2 > $1.2 }) {
      if length <= remaining { remaining -= length } else { try files.removeItem(at: url) }
    }
  }
}
