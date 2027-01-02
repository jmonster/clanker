import CryptoKit
import Foundation
import Security
import notify

enum HelperError: Error {
  case keychain(OSStatus)
  case invalidKey, invalidSummary
  case rejected(Int)
  case missingKey, missingPhone
}

/// Whose build this is, from its signature: a team, and an app ID that ends in ".bell".
enum Signer {
  static let id = Bundle.main.bundleIdentifier ?? ""
  static let team: String = {
    let task = SecTaskCreateFromSelf(nil)
    let groups = task.flatMap {
      SecTaskCopyValueForEntitlement($0, "keychain-access-groups" as CFString, nil) as? [String]
    }
    return String(groups?.first?.prefix(10) ?? "")
  }()
}

enum Keychain {
  /// Items that the user's phones read and write too.
  private static let shared = Signer.team + "." + Signer.id
  /// Items for Macs alone.
  private static let signing = shared + ".signing"

  private static func query(_ service: String, _ account: String?, in group: String, synced: Bool = true)
    -> [String: Any]
  {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecUseDataProtectionKeychain as String: true,
      kSecAttrService as String: service,
      kSecAttrAccessGroup as String: group,
      kSecAttrSynchronizable as String: synced,
    ]
    if let account { query[kSecAttrAccount as String] = account }
    return query
  }
  private static let key = query("Clanker APNs", "Key", in: signing)
  private static let sent = query("Clanker APNs", "Sent", in: signing, synced: false)

  private static func all(_ query: [String: Any]) throws -> [(account: String, data: Data)] {
    let lookup = query.merging([
      kSecMatchLimit as String: kSecMatchLimitAll,
      kSecReturnAttributes as String: true,
      kSecReturnData as String: true,
    ]) { $1 }
    var found: CFTypeRef?
    let status = SecItemCopyMatching(lookup as CFDictionary, &found)
    if status == errSecItemNotFound { return [] }
    guard status == errSecSuccess else { throw HelperError.keychain(status) }
    return (found as? [[String: Any]] ?? []).compactMap {
      guard let account = $0[kSecAttrAccount as String] as? String,
        let data = $0[kSecValueData as String] as? Data
      else { return nil }
      return (account, data)
    }
  }

  private static func store(_ data: Data, as item: [String: Any]) throws {
    // An unchanged item would still go out to every device.
    if try all(item).first?.data == data { return }
    let synced = item[kSecAttrSynchronizable as String] as? Bool == true
    let values: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: synced
        ? kSecAttrAccessibleAfterFirstUnlock : kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var status = SecItemUpdate(item as CFDictionary, values as CFDictionary)
    if status == errSecItemNotFound {
      status = SecItemAdd(item.merging(values) { $1 } as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw HelperError.keychain(status) }
  }

  private static func remove(_ item: [String: Any]) throws {
    let status = SecItemDelete(item as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw HelperError.keychain(status)
    }
  }

  /// What each Mac or phone writes one of, for the user's others.
  enum Shared: String, CaseIterable {
    case pass = "Clanker Pass"
    case appSettings = "Clanker App Settings"
    /// These hold API keys, and phones have no use for them.
    case macSettings = "Clanker Mac Settings"

    fileprivate var group: String { self == .macSettings ? signing : shared }
  }

  static func all(_ kind: Shared) throws -> [Data] {
    try all(query(kind.rawValue, nil, in: kind.group)).map(\.data)
  }

  /// When each device last changed its item.
  private static func versions(_ kind: Shared) throws -> [String: Date] {
    let lookup = query(kind.rawValue, nil, in: kind.group).merging([
      kSecMatchLimit as String: kSecMatchLimitAll,
      kSecReturnAttributes as String: true,
    ]) { $1 }
    var found: CFTypeRef?
    let status = SecItemCopyMatching(lookup as CFDictionary, &found)
    if status == errSecItemNotFound { return [:] }
    guard status == errSecSuccess else { throw HelperError.keychain(status) }
    return (found as? [[String: Any]] ?? []).reduce(into: [:]) {
      guard let account = $1[kSecAttrAccount as String] as? String else { return }
      $0[account] = $1[kSecAttrModificationDate as String] as? Date
    }
  }

  /// Prints every kind once it listens, and then each one that changes, here or on another device.
  static func watch() async {
    let (changes, change) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
    var token: Int32 = 0
    // macOS says this of the whole Keychain, and for what iCloud brings there is nothing else.
    notify_register_dispatch("com.apple.security.keychainchanged", &token, .global()) { _ in
      change.yield()
    }
    change.yield()
    var known: [Shared: [String: Date]] = [:]
    for await _ in changes {
      for kind in Shared.allCases {
        guard let now = try? versions(kind), now != known[kind] else { continue }
        known[kind] = now
        print(kind.rawValue)
      }
      fflush(stdout)
    }
  }

  static func share(_ kind: Shared, of device: String, data: Data) throws {
    let item = query(kind.rawValue, device, in: kind.group)
    if data.isEmpty { try remove(item) } else { try store(data, as: item) }
  }

  static func phones() throws -> [(id: String, phone: Phone)] {
    try all(query("Clanker Phone", nil, in: shared)).compactMap { item in
      (try? JSONDecoder().decode(Phone.self, from: item.data)).map { (item.account, $0) }
    }
  }

  static func forgetPhone(_ id: String) throws {
    try remove(query("Clanker Phone", id, in: shared))
  }

  static func importKey(id: String, data: Data) throws {
    guard id.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil,
      let pem = String(data: data, encoding: .utf8)
    else { throw HelperError.invalidKey }
    _ = try P256.Signing.PrivateKey(pemRepresentation: pem)
    try store(JSONEncoder().encode(SigningKey(id: id, pem: pem)), as: key)
  }

  static func signingKey() throws -> SigningKey {
    guard let data = try all(key).first?.data else { throw HelperError.missingKey }
    return try JSONDecoder().decode(SigningKey.self, from: data)
  }

  static func checkKey() throws { _ = try signingKey() }

  static var lastSent: Sent {
    get throws {
      try all(sent).first.flatMap { try? JSONDecoder().decode(Sent.self, from: $0.data) } ?? Sent()
    }
  }

  static func remember(_ value: Sent) throws {
    try store(JSONEncoder().encode(value), as: sent)
  }
}
