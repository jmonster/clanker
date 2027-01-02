import CryptoKit
import Foundation

enum AlertSound: String, CaseIterable {
  case pause, pipepowerdown, flagpole, `default`

  static var selected: Self {
    get { UserDefaults.standard.string(forKey: "alertSound").flatMap(Self.init(rawValue:)) ?? .pause }
    set { UserDefaults.standard.set(newValue.rawValue, forKey: "alertSound") }
  }

  var apnsName: String { self == .default ? "default" : rawValue + ".wav" }
}

/// What a phone tells the user's Macs, in iCloud Keychain. Only the phone writes it.
struct Phone: Decodable {
  struct Alerts: Decodable {
    let token: String
    let onlyWhenNeeded: Bool
  }
  let alerts: Alerts?
  /// The push token of each Mac's card, by the Mac's environment ID.
  let cards: [String: String]
}

/// Sends as this account's developer. It is the same on all of the user's Macs.
struct SigningKey: Codable {
  let id: String
  let pem: String
}

/// What this Mac remembers between deliveries.
struct Sent: Codable {
  var issued = 0
  var bearer = ""
  /// The cards that ended. Apple refuses their tokens.
  var ended: [String] = []
}

extension Data {
  fileprivate var base64URL: String {
    base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }
}

final class Push: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private lazy var session: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.urlCredentialStorage = nil
    config.timeoutIntervalForResource = 20
    return URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }()

  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }

  /// Apple wants a new token at most every 20 minutes and at least every hour. All of the user's Macs
  /// date theirs alike, so together they don't ask for more.
  private func bearer() throws -> String {
    var sent = try Keychain.lastSent
    let issued = Int(Date().timeIntervalSince1970) / 2700 * 2700
    if sent.issued == issued { return sent.bearer }
    let key = try Keychain.signingKey()
    let header = try JSONSerialization.data(withJSONObject: ["alg": "ES256", "kid": key.id])
      .base64URL
    let claims = try JSONSerialization.data(withJSONObject: ["iss": Signer.team, "iat": issued])
      .base64URL
    let input = header + "." + claims
    let signature = try P256.Signing.PrivateKey(pemRepresentation: key.pem)
      .signature(for: Data(input.utf8)).rawRepresentation
    sent.issued = issued
    sent.bearer = input + "." + signature.base64URL
    try Keychain.remember(sent)
    return sent.bearer
  }

  static func payload(_ alert: Alert, from environmentId: String) throws -> Data {
    var body: [String: String] = [:]
    if !alert.threadId.isEmpty {
      body = ["environmentId": environmentId, "threadId": alert.threadId]
    }
    var aps: [String: Any] = [
      "alert": ["title": "Clanker", "body": alert.headline],
      "sound": AlertSound.selected.apnsName,
    ]
    if alert.phase == .messenger { aps["thread-id"] = alert.threadId }
    return try JSONSerialization.data(withJSONObject: ["aps": aps, "body": body])
  }

  static func cardPayload(_ summary: ActivitySummary?, from environmentId: String, now: Int) throws
    -> Data
  {
    let ending = (summary?.activeCount ?? 0) == 0
    var aps: [String: Any] = ["timestamp": now, "event": ending ? "end" : "update"]
    if ending {
      aps["dismissal-date"] = now + (summary == nil ? 0 : 900)
    } else {
      let working =
        summary?.activities.contains { ["running", "starting"].contains($0["phase"]) } == true
      aps["stale-date"] = now + (working ? 600 : 86400)
    }
    guard var summary else { return try JSONSerialization.data(withJSONObject: ["aps": aps]) }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    // Expo's props are a JSON string inside the APNs JSON. Limit the final encoded size.
    while true {
      let props = String(decoding: try encoder.encode(summary), as: UTF8.self)
      aps["content-state"] = ["name": "AgentActivity/" + environmentId, "props": props]
      let data = try JSONSerialization.data(
        withJSONObject: ["aps": aps], options: [.withoutEscapingSlashes])
      if data.count <= 4096 { return data }
      guard !summary.activities.isEmpty else { throw HelperError.invalidSummary }
      summary.activities.removeLast()
    }
  }

  func deliver(_ delivery: Delivery) async throws {
    defer { session.finishTasksAndInvalidate() }
    var failure: Error?
    for (id, phone) in try Keychain.phones() {
      do {
        if let alert = delivery.alert, let device = phone.alerts,
          alert.phase != .completed || !device.onlyWhenNeeded
        {
          try await send(alert, from: delivery.environmentId, to: device, of: id)
        }
        if delivery.alert == nil, let card = phone.cards[delivery.environmentId] {
          try await update(card, with: delivery)
        }
      } catch HelperError.rejected(429) {
        throw HelperError.rejected(429)
      } catch {
        failure = error
      }
    }
    if let failure { throw failure }
  }

  private func send(_ alert: Alert, from environmentId: String, to device: Phone.Alerts, of id: String)
    async throws
  {
    do {
      try await post(
        token: device.token, body: Self.payload(alert, from: environmentId), live: false,
        urgent: true, collapse: alert.phase == .messenger ? alert.threadId : "clanker-alert")
    } catch HelperError.rejected(410) {
      // Clanker is no longer on that phone.
      try Keychain.forgetPhone(id)
    }
  }

  private func update(_ card: String, with delivery: Delivery) async throws {
    if try Keychain.lastSent.ended.contains(card) { return }
    let ending = (delivery.activity?.activeCount ?? 0) == 0
    do {
      try await post(
        token: card,
        body: Self.cardPayload(
          delivery.activity, from: delivery.environmentId,
          now: Int(Date().timeIntervalSince1970)),
        live: true, urgent: ending)
      if !ending { return }
    } catch HelperError.rejected(410) {
      // The user dismissed the card, and the phone hasn't said so yet.
    }
    var sent = try Keychain.lastSent
    sent.ended = (sent.ended + [card]).suffix(20)
    try Keychain.remember(sent)
  }

  private func post(
    token: String, body: Data, live: Bool, urgent: Bool, collapse: String? = nil
  ) async throws {
    let endpoint = URL(string: "https://api.sandbox.push.apple.com/3/device/")!
    var request = URLRequest(url: endpoint.appendingPathComponent(token))
    request.httpMethod = "POST"
    request.httpBody = body
    request.setValue("bearer " + (try bearer()), forHTTPHeaderField: "authorization")
    let topic = String(Signer.id.dropLast(".bell".count)) + (live ? ".push-type.liveactivity" : "")
    request.setValue(topic, forHTTPHeaderField: "apns-topic")
    request.setValue(live ? "liveactivity" : "alert", forHTTPHeaderField: "apns-push-type")
    request.setValue(collapse, forHTTPHeaderField: "apns-collapse-id")
    request.setValue(urgent ? "10" : "5", forHTTPHeaderField: "apns-priority")
    request.setValue(
      String(Int(Date().timeIntervalSince1970) + 300), forHTTPHeaderField: "apns-expiration")
    request.setValue("application/json", forHTTPHeaderField: "content-type")
    let (_, response) = try await session.data(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard status == 200 else { throw HelperError.rejected(status) }
  }
}
