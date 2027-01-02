import ExpoModulesCore
import Network
import PixelBriteLink

public final class PixelBriteLinkModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PixelBriteLink")

    OnCreate { Links.shared.open() }
    OnAppEntersBackground { Links.shared.pause() }
    OnAppEntersForeground { Links.shared.resume() }

    // The loopback ports that reach a computer.
    Function("ports") { Links.shared.ports }

    // Gets the phone let in. The answer has the new port, and the computer's welcome.
    AsyncFunction("join") { (invitation: String, name: String) -> [String: Any] in
      let (port, welcome) = try Links.shared.join(invitation, name: name)
      return ["port": port, "welcome": welcome]
    }

    AsyncFunction("remove") { (port: Int) in
      Links.shared.remove(port)
    }

    // Tells every link a computer's present relays. The links to other computers ignore them.
    AsyncFunction("update") { (invitation: String) in
      Links.shared.update(invitation)
    }
  }
}

private struct LinkError: LocalizedError {
  let errorDescription: String?
}

/// The phone's links to computers. Each has the phone's private key for that computer, so they stay
/// in this phone's Keychain. They outlast the module, which a reload of the app's JavaScript replaces.
private final class Links {
  static let shared = Links()

  private final class Link {
    let port: Int
    var handle: OpaquePointer?

    init(port: Int) {
      self.port = port
    }
  }

  private let queue = DispatchQueue(label: "PixelBriteLink")
  private let network = NWPathMonitor()
  private var links: [Int: Link] = [:]
  private var isOpen = false

  private var running: [OpaquePointer] { links.values.compactMap(\.handle) }

  var ports: [Int] {
    queue.sync { Array(links.keys) }
  }

  func open() {
    queue.async { [self] in
      guard !isOpen else { return }
      isOpen = true
      for (port, json) in Keychain.all() {
        start(json, port: port)
      }
      var previous: NWPath?
      network.pathUpdateHandler = { [self] path in
        defer { previous = path }
        guard let previous, previous != path else { return }
        running.forEach { pixelbrite_link_network_change($0) }
      }
      network.start(queue: queue)
    }
  }

  func pause() {
    queue.async { [self] in running.forEach { pixelbrite_link_pause($0) } }
  }

  func resume() {
    queue.async { [self] in running.forEach { pixelbrite_link_resume($0) } }
  }

  func join(_ invitation: String, name: String) throws -> (port: Int, welcome: String) {
    var error: UnsafeMutablePointer<CChar>?
    guard let json = pixelbrite_link_join(invitation, name, &error) else {
      throw LinkError(errorDescription: take(error))
    }
    guard
      let joined = try JSONSerialization.jsonObject(with: Data(take(json).utf8)) as? [String: Any],
      let welcome = joined["welcome"] as? String,
      let link = joined["link"] as? [String: Any],
      let port = link["port"] as? Int
    else { throw LinkError(errorDescription: "The computer's answer has no link") }
    let text = String(decoding: try JSONSerialization.data(withJSONObject: link), as: UTF8.self)
    try Keychain.save(text, port: port)
    queue.sync { start(text, port: port) }
    return (port, welcome)
  }

  func remove(_ port: Int) {
    queue.sync {
      Keychain.remove(port)
      if let handle = links.removeValue(forKey: port)?.handle {
        pixelbrite_link_stop(handle)
      }
    }
  }

  func update(_ invitation: String) {
    queue.async { [self] in running.forEach { pixelbrite_link_update($0, invitation) } }
  }

  private func start(_ json: String, port: Int) {
    let link = Link(port: port)
    var error: UnsafeMutablePointer<CChar>?
    link.handle = pixelbrite_link_start(
      json,
      { event, context in
        guard let event, let context else { return }
        let link = Unmanaged<Link>.fromOpaque(context).takeUnretainedValue()
        Links.shared.hear(String(cString: event), port: link.port)
      },
      Unmanaged.passUnretained(link).toOpaque(),
      &error
    )
    if link.handle == nil {
      NSLog("PixelBriteLink: %@", take(error))
    }
    links[port] = link
  }

  private func hear(_ event: String, port: Int) {
    guard
      let event = try? JSONSerialization.jsonObject(with: Data(event.utf8)) as? [String: Any],
      event["type"] as? String == "link",
      let link = event["link"],
      let json = try? JSONSerialization.data(withJSONObject: link)
    else { return }
    queue.async { [self] in
      if links[port] != nil {
        try? Keychain.save(String(decoding: json, as: UTF8.self), port: port)
      }
    }
  }

  private func take(_ string: UnsafeMutablePointer<CChar>?) -> String {
    guard let string else { return "" }
    defer { pixelbrite_link_string_free(string) }
    return String(cString: string)
  }
}

private enum Keychain {
  private static let service: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    // The links that phones already have are under this name.
    kSecAttrService as String: "pixelbrite-loopback",
  ]

  static func all() -> [(port: Int, json: String)] {
    let query = service.merging([
      kSecMatchLimit as String: kSecMatchLimitAll,
      kSecReturnAttributes as String: true,
      kSecReturnData as String: true,
    ]) { $1 }
    var found: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess else { return [] }
    return (found as? [[String: Any]] ?? []).compactMap { item in
      guard
        let port = (item[kSecAttrAccount as String] as? String).flatMap(Int.init),
        let data = item[kSecValueData as String] as? Data
      else { return nil }
      return (port, String(decoding: data, as: UTF8.self))
    }
  }

  static func save(_ json: String, port: Int) throws {
    let item = service.merging([kSecAttrAccount as String: String(port)]) { $1 }
    let value: [String: Any] = [
      kSecValueData as String: Data(json.utf8),
      // Links also start when the system opens the app while the phone is locked.
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var status = SecItemUpdate(item as CFDictionary, value as CFDictionary)
    if status == errSecItemNotFound {
      status = SecItemAdd(item.merging(value) { $1 } as CFDictionary, nil)
    }
    guard status == errSecSuccess else {
      throw LinkError(errorDescription: "The Keychain refused the link (\(status))")
    }
  }

  static func remove(_ port: Int) {
    SecItemDelete(service.merging([kSecAttrAccount as String: String(port)]) { $1 } as CFDictionary)
  }
}
