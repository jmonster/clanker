import AppKit
import Contacts
import notify
import Foundation
import SystemConfiguration

struct Delivery: Decodable {
  /// The Mac this comes from.
  let environmentId: String
  let alert: Alert?
  let activity: ActivitySummary?
}

struct ActivitySummary: Codable {
  let subtitle: String
  let activeCount: Int
  let updatedAt: String
  var activities: [[String: String]]
  let title = "Clanker"
  let machine = SCDynamicStoreCopyComputerName(nil, nil) as String?
  let scheme = "clanker"

  private enum CodingKeys: CodingKey {
    case subtitle, activeCount, updatedAt, activities, title, machine, scheme
  }
}

struct Alert: Decodable {
  enum Phase: String, Decodable {
    case completed, failed, test, messenger
    case deviceWaiting = "waiting"
    case deviceJoined = "joined"
    case input = "waiting_for_input"
    case approval = "waiting_for_approval"
  }
  let threadId: String
  let phase: Phase
  var headline: String {
    switch phase {
    case .messenger: "New Messenger message"
    case .test: "Test alert from your Mac"
    case .deviceWaiting: "A device asks to connect to your Mac"
    case .deviceJoined: "A new device connected to your Mac"
    case .completed: "Agent finished"
    case .failed: "Agent failed"
    case .input: "Waiting for input"
    case .approval: "Approval needed"
    }
  }
}

@main
enum Command {
  @MainActor static func main() async {
    let args = CommandLine.arguments
    do {
      guard args.count > 1 else { exit(64) }
      switch args[1] {
      case "message-link-preview":
        guard MessagesSettings.enabled else { exit(7) }
        let text = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
        let preview = await MessageLink.preview(text)
        try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(preview))
      case "message-location":
        guard MessagesSettings.enabled else { exit(7) }
        let location = MessageLocation()
        let link = await location.link()
        withExtendedLifetime(location) { if let link { print(link) } }
      case "messages-settings" where args.count == 3:
        struct Settings: Encodable {
          let access: String
          let previews: Bool
        }
        let access: String
        switch args[2] {
        case "manageMessenger":
          notify_post("clanker.messenger.settings")
          access = await MessagesSettings.status()
        case "status": access = await MessagesSettings.status()
        case "enable", "disable": access = await MessagesSettings.configure(args[2] == "enable")
        case "showPreviews", "hidePreviews":
          MessagesSettings.setPreviews(args[2] == "showPreviews")
          access = await MessagesSettings.status()
        default: exit(64)
        }
        let settings = Settings(access: access, previews: MessagesSettings.previews)
        try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(settings))
      case "messenger-photo" where args.count == 4:
        let media = FileManager.default.homeDirectoryForCurrentUser
          .appendingPathComponent(".clanker/messenger/media").resolvingSymlinksInPath()
        let path = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
        let original = URL(fileURLWithPath: path).resolvingSymlinksInPath()
        guard let photo = MessagePhoto(rawValue: args[2]), let row = Int64(args[3]),
          original.deletingLastPathComponent().path == media.path else { exit(64) }
        let result = try photo.render(original, attachment: row, cache: media)
        print(String(decoding: try JSONEncoder().encode(result.path), as: UTF8.self))
      case "message-asset" where args.count == 3:
        guard MessagesSettings.enabled else { exit(7) }
        let parts = args[2].split(separator: "-")
        if parts.count == 4, let row = Int64(parts[2]),
          let file = Int64(parts[3])
        {
          let path = try AppleMessages().media(message: row, attachment: file)
          let result: String
          if let photo = MessagePhoto(rawValue: String(parts[1])) {
            result = (try? photo.render(URL(fileURLWithPath: path), attachment: file))?.path ?? path
          } else if parts[1] == "file" {
            result = path
          } else {
            exit(64)
          }
          print(String(decoding: try JSONEncoder().encode(result), as: UTF8.self))
        } else if parts.count == 3, parts[1] == "avatar", let id = Int64(parts[2]) {
          guard let photo = try MessageContacts().photo(of: AppleMessages().addresses(id)) else {
            exit(1)
          }
          print(photo.base64EncodedString())
        } else {
          exit(64)
        }
      case "message-search":
        guard MessagesSettings.enabled else { print("[]"); return }
        let query = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
        let chat = args.count > 2 ? Int64(args[2]) : nil
        guard args.count == 2 || chat != nil else { exit(64) }
        let matches = try AppleMessages().search(query, chat: chat)
        try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(matches))
      case "message-recipients":
        guard MessagesSettings.enabled else { exit(7) }
        let query = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
        let results = try MessageContacts().find(query, in: AppleMessages())
        try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(results))
      case "reply":
        guard MessagesSettings.enabled else { exit(7) }
        struct Reply: Decodable {
          let chat: Int64?
          let route: UUID?
          let recipient: String?
          let text: String
          let files: [String]
        }
        let reply = try JSONDecoder().decode(
          Reply.self, from: FileHandle.standardInput.readDataToEndOfFile())
        let source = try AppleMessages()
        let target: (guid: String?, address: String?)
        if let chat = reply.chat, let route = reply.route, reply.recipient == nil {
          target = try source.target(chat: chat, route: route)
        } else if let typed = reply.recipient, MessageAddress(typed)?.value == typed,
          reply.chat == nil, reply.route == nil
        {
          target = (nil, typed)
        } else {
          throw AppleMessages.ReadError.invalidRecord
        }
        guard await MessagesSettings.automation(ask: false) == noErr else { exit(8) }
        let files = try reply.files.map {
          MessageSender.Part.file(try MessageSender.stage(URL(fileURLWithPath: $0)))
        }
        let thread = try await MessageSender(messages: source).send(
          (reply.text.isEmpty ? [] : [.text(reply.text)]) + files,
          chat: reply.chat, guid: target.guid, address: target.address)
        if let thread { print(thread) }
      case "conversations", "conversation":
        let chat = args.count > 2 ? Int64(args[2]) : nil
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        var activity: (head: String, months: [AppleMessages.Month])?
        func publish(_ source: AppleMessages, _ contacts: MessageContacts) throws {
          func name(_ handle: String) -> String { contacts.name(handle) ?? handle }
          func title(_ handles: String) -> String {
            handles.components(separatedBy: ", ").map(name).joined(separator: ", ")
          }
          let data: Data
          if let chat {
            var messages: [AppleMessages.Message]
            if args.count == 3 {
              messages = try source.messages(chat: chat, before: .max, row: .max)
            } else if args.count == 5 && args[3] == "around" {
              messages = try source.messages(chat: chat, around: args[4])
            } else if args.count == 5 || args.count == 6,
              let date = Int64(args[3]), let row = Int64(args[4])
            {
              messages = args.count == 6
                ? try source.messages(chat: chat, after: date, row: row)
                : try source.messages(chat: chat, before: date, row: row)
            } else { exit(64) }
            if let first = messages.first {
              messages[0].title = title(first.title)
              if args.count == 3 {
                messages[0].addresses = try source.addresses(chat)
                if activity?.head != first.id {
                  let previous = activity.flatMap { old in
                    messages.contains { $0.id == old.head } ? old.months : nil
                  }
                  activity = (first.id, try source.months(chat: chat, refreshing: previous ?? []))
                }
                messages[0].months = activity?.months
              }
            }
            for index in messages.indices {
              messages[index].sender = messages[index].sender.map(name)
              if let event = messages[index].event, event.kind != "named" {
                messages[index].event?.subject = event.subject.map(name)
              }
            }
            data = try encoder.encode(messages)
          } else {
            guard args[1] == "conversations" else { exit(64) }
            var chats = try source.conversations(previews: MessagesSettings.previews)
            for index in chats.indices { chats[index].title = title(chats[index].title) }
            data = try encoder.encode(chats)
          }
          try FileHandle.standardOutput.write(contentsOf: data + Data([10]))
        }
        if args.count >= 5 {
          guard MessagesSettings.enabled else { exit(7) }
          try publish(AppleMessages(), MessageContacts())
          return
        }
        FileHandle.standardInput.readabilityHandler = { if $0.availableData.isEmpty { exit(0) } }
        let (changes, change) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        var token: Int32 = 0
        notify_register_dispatch(MessagesSettings.changed, &token, .main) { _ in change.yield() }
        NotificationCenter.default.addObserver(
          forName: .CNContactStoreDidChange, object: nil, queue: .main
        ) { _ in change.yield() }
        var monitor: AppleMessagesMonitor?
        defer { notify_cancel(token); withExtendedLifetime(monitor) {} }
        change.yield()
        for await _ in changes {
          monitor = nil
          UserDefaults.standard.synchronize()
          guard MessagesSettings.enabled else {
            try FileHandle.standardOutput.write(contentsOf: Data((chat == nil ? "null\n" : "[]\n").utf8))
            continue
          }
          let contacts = MessageContacts()
          monitor = try AppleMessagesMonitor(queue: .main) { result in
            do { try publish(result.get(), contacts) } catch { exit(1) }
          }
          try publish(AppleMessages(), contacts)
        }
      case "messages-setup", "messages-check":
        if args[1] == "messages-setup" {
          let result = await MessagesSettings.configure(true)
          guard result == "on" else { print("Allow access in Privacy & Security → " + result); exit(8) }
        }
        guard MessagesSettings.enabled else { print("Apple Messages is off."); exit(7) }
        let source = try AppleMessages()
        let contacts = MessageContacts()
        let known = try source.conversations().filter { contacts.name($0.title) != nil }
        let match = try known.first.map {
          try contacts.find($0.title, in: source).contains { $0.threadId != nil }
        }
        let photo = try known.contains { try contacts.photo(of: source.addresses($0.chat)) != nil }
        let automation = await MessagesSettings.automation(ask: false)
        var (chat, text) = (false, false)
        if automation == noErr, let sample = known.first, let route = sample.route {
          let target = try source.target(chat: sample.chat, route: route)
          let sender = MessageSender(messages: source)
          chat = (try? sender.resolve(.chat(target.guid))) != nil
          text = (try? sender.resolve(.person(target.address ?? "", asText: true))) != nil
        }
        print(
          "Apple Messages · Contacts \(MessageContacts.allowed ? "allowed" : "unavailable") · \(known.count) people named · existing chat match \(match ?? false) · thumbnail \(photo) · Automation \(automation) · chat lookup \(chat) · text messages \(text)"
        )
        if automation != noErr { exit(8) }
      case "prepare":
        exit(Handoff.open(home: FileManager.default.homeDirectoryForCurrentUser) ? 0 : 1)
      case "share" where args.count == 4:
        guard let kind = Keychain.Shared(rawValue: args[2]) else { exit(64) }
        try Keychain.share(kind, of: args[3], data: FileHandle.standardInput.readDataToEndOfFile())
      case "shared" where args.count == 3:
        guard let kind = Keychain.Shared(rawValue: args[2]) else { exit(64) }
        for item in try Keychain.all(kind) { print(String(decoding: item, as: UTF8.self)) }
      case "watch":
        // Ends with the program that reads this.
        FileHandle.standardInput.readabilityHandler = { if $0.availableData.isEmpty { exit(0) } }
        await Keychain.watch()
      case "import" where args.count == 3:
        try Keychain.importKey(id: args[2], data: FileHandle.standardInput.readDataToEndOfFile())
      case "status":
        try Keychain.checkKey()
        let phones = try Keychain.phones()
        if phones.isEmpty { throw HelperError.missingPhone }
        for (id, phone) in phones {
          print(
            "Phone \(id): \(phone.alerts == nil ? "no alerts" : "alerts"), \(phone.cards.count) cards"
          )
        }
      case "sound":
        if args.count > 2 {
          guard args.count == 3, let sound = AlertSound(rawValue: args[2]) else {
            print("Choose " + AlertSound.allCases.map(\.rawValue).joined(separator: ", "))
            exit(64)
          }
          AlertSound.selected = sound
        }
        print(AlertSound.selected.rawValue)
      case "test":
        try Keychain.checkKey()
        if try Keychain.phones().isEmpty { throw HelperError.missingPhone }
        try await Push().deliver(
          Delivery(environmentId: "", alert: Alert(threadId: "", phase: .test), activity: nil))
        print("Apple accepted the test notification")
      case "device" where args.count == 3:
        guard let phase = Alert.Phase(rawValue: args[2]) else { exit(64) }
        // Without a Mac's ID it changes no card.
        try await Push().deliver(
          Delivery(environmentId: "", alert: Alert(threadId: "", phase: phase), activity: nil))
      case "send":
        let data = FileHandle.standardInput.readDataToEndOfFile()
        try await Push().deliver(JSONDecoder().decode(Delivery.self, from: data))
      default: exit(64)
      }
    } catch let failure as MessageSender.Failure {
      exit(failure.rawValue)
    } catch AppleMessages.ReadError.inaccessible {
      print("Allow access to Messages in System Settings → Privacy & Security.")
      exit(1)
    } catch AppleMessages.ReadError.query(let code) {
      print("Messages database error (\(code))")
      exit(1)
    } catch HelperError.missingKey {
      print("Missing Clanker APNs key")
      exit(2)
    } catch HelperError.missingPhone {
      print("No phone has registered in iCloud Keychain")
      exit(3)
    } catch HelperError.rejected(let status) {
      print("APNs rejected the notification (HTTP \(status))")
      exit(status == 429 ? 4 : 5)
    } catch HelperError.keychain(let status) {
      print("Keychain unavailable (\(status))")
      exit(6)
    } catch {
      print("Clanker helper operation failed")
      exit(1)
    }
  }
}
