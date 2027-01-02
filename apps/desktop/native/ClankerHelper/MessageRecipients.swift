import AppKit
import Contacts
import Foundation
import notify

struct MessageRecipient: Encodable {
  let name: String?
  let address: String
  let threadId: String?
}

/// The people in Contacts, by the addresses that Messages knows them by.
struct MessageContacts {
  static var allowed: Bool { CNContactStore.authorizationStatus(for: .contacts) == .authorized }
  private static let keys = [
    CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
    CNContactNicknameKey as CNKeyDescriptor, CNContactOrganizationNameKey as CNKeyDescriptor,
    CNContactPhoneNumbersKey as CNKeyDescriptor, CNContactEmailAddressesKey as CNKeyDescriptor,
  ]
  private struct Entry {
    let address: MessageAddress
    let name: String?
    let id: String
  }
  private let entries: [String: [Entry]]

  /// Matches addresses itself, because on macOS 27 Contacts finds nobody by a phone number.
  init() {
    var entries: [String: [Entry]] = [:]
    if Self.allowed {
      let everyone = CNContactFetchRequest(keysToFetch: Self.keys)
      try? CNContactStore().enumerateContacts(with: everyone) { person, _ in
        for address in Self.addresses(person) {
          entries[address.key, default: []].append(
            Entry(address: address, name: Self.name(person), id: person.identifier))
        }
      }
    }
    self.entries = entries
  }

  private func entry(_ handle: String) -> Entry? {
    guard let address = MessageAddress(handle) else { return nil }
    return entries[address.key]?.first { $0.address.matches(address) }
  }

  func name(_ handle: String) -> String? { entry(handle)?.name }

  func find(_ query: String, in messages: AppleMessages) throws -> [MessageRecipient] {
    var seen: [MessageAddress] = []
    var found: [MessageRecipient] = []
    func add(_ address: MessageAddress, name: String?) throws {
      guard found.count < 20, !seen.contains(where: address.matches) else { return }
      let chat = try messages.directChat(address)
      seen.append(address)
      found.append(
        MessageRecipient(
          name: name, address: chat?.address ?? address.value, threadId: chat?.threadId))
    }
    if let typed = MessageAddress(query) {
      try add(typed, name: name(query))
    } else if Self.allowed {
      let people = try CNContactStore().unifiedContacts(
        matching: CNContact.predicateForContacts(matchingName: query), keysToFetch: Self.keys)
      for person in people {
        for address in Self.addresses(person) { try add(address, name: Self.name(person)) }
      }
    }
    return found
  }

  private static func name(_ person: CNContact) -> String? {
    [person.nickname, CNContactFormatter.string(from: person, style: .fullName),
      person.organizationName]
      .lazy.compactMap { $0 }.first { !$0.isEmpty }
  }

  private static func addresses(_ person: CNContact) -> [MessageAddress] {
    (person.phoneNumbers.map(\.value.stringValue) + person.emailAddresses.map { $0.value as String })
      .compactMap(MessageAddress.init)
  }

  func photo(of addresses: [String]) -> Data? {
    let store = CNContactStore()
    func thumbnail(_ handle: String) -> Data? {
      entry(handle).flatMap {
        try? store.unifiedContact(
          withIdentifier: $0.id, keysToFetch: [CNContactThumbnailImageDataKey as CNKeyDescriptor])
      }?.thumbnailImageData
    }
    if addresses.count == 1 { return thumbnail(addresses[0]) }
    let images = addresses.prefix(4).compactMap { thumbnail($0).flatMap(NSImage.init(data:)) }
    guard images.count >= 2 else { return nil }
    let collage = NSImage(size: NSSize(width: 96, height: 96))
    collage.lockFocus()
    for (index, image) in images.enumerated() {
      let bounds = NSRect(x: index % 2 * 48, y: index < 2 ? 48 : 0, width: 48, height: 48)
      image.draw(in: bounds)
    }
    collage.unlockFocus()
    guard let data = collage.tiffRepresentation else { return nil }
    return NSBitmapImageRep(data: data)?.representation(using: .png, properties: [:])
  }
}

enum MessagesSettings {
  private static let key = "appleMessages"
  static let changed = Signer.id + ".apple-messages"
  static var enabled: Bool { UserDefaults.standard.bool(forKey: key) }
  static var previews: Bool { UserDefaults.standard.bool(forKey: "messagePreviews") }

  static func setPreviews(_ show: Bool) {
    UserDefaults.standard.set(show, forKey: "messagePreviews")
    publishChange()
  }


  static func status() async -> String {
    guard enabled else { return "off" }
    guard FileManager.default.isReadableFile(atPath: AppleMessages.source.path) else { return "AllFiles" }
    guard CNContactStore.authorizationStatus(for: .contacts) == .authorized else { return "Contacts" }
    // Checking a preference must not launch Messages.
    if !NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.MobileSMS").isEmpty,
      await automation(ask: false) != noErr { return "Automation" }
    return "on"
  }

  static func configure(_ enable: Bool) async -> String {
    if enable {
      let readable = (try? AppleMessages()) != nil
      if CNContactStore.authorizationStatus(for: .contacts) == .notDetermined {
        _ = try? await CNContactStore().requestAccess(for: .contacts)
      }
      let authorized = await automation(ask: true) == noErr
      if !readable { return missing("AllFiles") }
      if CNContactStore.authorizationStatus(for: .contacts) != .authorized {
        return missing("Contacts")
      }
      if !authorized { return missing("Automation") }
    }
    UserDefaults.standard.set(enable, forKey: key)
    publishChange()
    return enable ? "on" : "off"
  }

  private static func publishChange() {
    // The conversation monitors are separate processes. Publish only after saving.
    UserDefaults.standard.synchronize()
    notify_post(changed)
  }

  private static func missing(_ pane: String) -> String {
    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_" + pane) {
      NSWorkspace.shared.open(url)
    }
    return pane
  }

  static func automation(ask: Bool) async -> OSStatus {
    let bundle = "com.apple.MobileSMS"
    // Apple Events can only check permission against a running target.
    if NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty {
      let configuration = NSWorkspace.OpenConfiguration()
      configuration.activates = false
      guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle),
        (try? await NSWorkspace.shared.openApplication(at: url, configuration: configuration)) != nil
      else { return OSStatus(procNotFound) }
    }
    let target = NSAppleEventDescriptor(bundleIdentifier: bundle)
    return AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, ask)
  }
}
