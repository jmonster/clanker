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
    case completed, failed, test
    case deviceWaiting = "waiting"
    case deviceJoined = "joined"
    case input = "waiting_for_input"
    case approval = "waiting_for_approval"
  }
  let threadId: String
  let phase: Phase
  var headline: String {
    switch phase {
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
          print("Phone \(id): \(phone.alerts == nil ? "no alerts" : "alerts"), \(phone.cards.count) cards")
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
