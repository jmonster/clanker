import Foundation

/// Sends through Messages, one part at a time, and waits for the row that each leaves in its
/// database. A part that may have gone out is never sent again.
@MainActor
struct MessageSender {
  enum Part {
    case text(String)
    case file(URL)
  }
  enum Target {
    case chat(String)
    case person(String, asText: Bool)
  }
  /// The helper's exit codes.
  enum Failure: Int32, Error {
    case unconfirmed = 1
    /// Nothing was sent.
    case needsTextForwarding = 9
    case unreachable = 10
    /// Messages gave no answer before anything was sent.
    case notResponding = 11
  }

  let messages: AppleMessages
  /// Checks that Messages can send to someone, and returns their address as its database has it.
  var resolve = MessageScript.resolve
  var deliver = MessageScript.deliver
  var second = Duration.seconds(1)

  /// Returns the conversation it went to.
  func send(_ parts: [Part], chat: Int64?, guid: String?, address typed: String?) async throws
    -> String?
  {
    var (chat, guid, address) = (chat, guid, typed)
    if let typed, chat == nil {
      guard let known = try find(.person(typed, asText: false)) else { throw Failure.unreachable }
      let existing = try MessageAddress(known).flatMap(messages.directChat)
      (chat, guid, address) = (existing?.chat, existing?.guid, known)
    }
    let phone = address.flatMap(MessageAddress.init)?.isPhone == true ? address : nil
    let route = try phone.flatMap(messages.route)

    var target: Target
    if let guid, route != .refused, try find(.chat(guid)) != nil {
      target = .chat(guid)
    } else if let address {
      // Messages forgets older conversations, but still knows how to reach the person.
      target = try person(address, asText: route == .text || route == .refused)
    } else {
      throw Failure.unreachable
    }

    var threadId: String?
    for (index, part) in parts.enumerated() {
      var receipt = try await send(part, to: target, chat: chat, address: address)
      if index == 0, route == nil, let phone, try await refused(&receipt) {
        target = try person(phone, asText: true)
        receipt = try await send(part, to: target, chat: chat, address: address)
      }
      threadId = receipt.latest.threadId
    }
    return threadId
  }

  private func person(_ address: String, asText: Bool) throws -> Target {
    let target = Target.person(address, asText: asText)
    guard try find(target) != nil else {
      throw asText ? Failure.needsTextForwarding : .unreachable
    }
    return target
  }

  /// Nil when Messages says that it has nobody there. Its silence ends the send instead.
  private func find(_ target: Target) throws -> String? {
    do {
      return try resolve(target)
    } catch Failure.notResponding {
      throw Failure.notResponding
    } catch {
      return nil
    }
  }

  private struct Sent {
    let read: () throws -> AppleMessages.Receipt?
    var latest: AppleMessages.Receipt
  }

  private func send(_ part: Part, to target: Target, chat: Int64?, address: String?) async throws
    -> Sent
  {
    let last = try messages.latest()
    try deliver(part, target)
    let read = { try messages.receipt(for: part, after: last, chat: chat, address: address) }
    guard let receipt = try await wait(8, for: read, until: { _ in true }) else {
      throw Failure.unconfirmed
    }
    return Sent(read: read, latest: receipt)
  }

  /// Whether iMessage has nobody at this number. With a first message that is all a failure can
  /// mean, and only then is it safe to send the same words again as a text message.
  private func refused(_ sent: inout Sent) async throws -> Bool {
    let none = { (receipt: AppleMessages.Receipt) in [4, 21, 22, 23].contains(receipt.error) }
    sent.latest = try await wait(12, for: sent.read) { $0.sent || $0.error != 0 } ?? sent.latest
    guard none(sent.latest) else { return false }
    // Messages may turn the row into a text message itself.
    sent.latest = try await wait(3, for: sent.read) { !none($0) } ?? sent.latest
    return none(sent.latest)
  }

  /// The row once it is as wanted, or as it is when time runs out.
  private func wait(
    _ seconds: Int, for read: () throws -> AppleMessages.Receipt?,
    until done: (AppleMessages.Receipt) -> Bool
  ) async throws -> AppleMessages.Receipt? {
    let end = ContinuousClock.now + second * seconds
    while true {
      let receipt = try read()
      if receipt.map(done) == true || .now >= end { return receipt }
      try await Task.sleep(for: second / 8)
    }
  }

  /// Messages can only read files in its own folder, and keeps using them from there.
  static func stage(_ file: URL) throws -> URL {
    let folder = AppleMessages.source.deletingLastPathComponent()
      .appendingPathComponent("Attachments/Clanker/" + UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let copy = folder.appendingPathComponent(file.lastPathComponent)
    try FileManager.default.copyItem(at: file, to: copy)
    return copy
  }
}

/// Messages' scripting. What to send and to whom are parameters of the call, never part of the
/// source, so nothing in a message can run. A script gets no answer off the main thread.
@MainActor
enum MessageScript {
  static func resolve(_ target: MessageSender.Target) throws -> String {
    try call("resolve", target).stringValue ?? ""
  }

  static func deliver(_ part: MessageSender.Part, to target: MessageSender.Target) throws {
    switch part {
    case .text(let text): try call("deliver", target, text, "")
    case .file(let url): try call("deliver", target, "", url.path)
    }
  }

  private static let script = NSAppleScript(
    source: """
      on destination(theChat, thePerson, asText)
        tell application "Messages"
          if theChat is not "" then return chat id theChat
          if asText is "yes" then return participant thePerson of (first account whose service type is SMS and enabled is true)
          return participant thePerson of (first account whose service type is iMessage and enabled is true)
        end tell
      end destination

      on resolve(theChat, thePerson, asText)
        with timeout of 15 seconds
          set theTarget to destination(theChat, thePerson, asText)
          tell application "Messages"
            if theChat is not "" then return id of theTarget
            return handle of theTarget
          end tell
        end timeout
      end resolve

      on deliver(theChat, thePerson, asText, theText, thePath)
        with timeout of 15 seconds
          set theTarget to destination(theChat, thePerson, asText)
          if thePath is "" then
            tell application "Messages" to send theText to theTarget
          else
            set theFile to POSIX file thePath as alias
            tell application "Messages" to send theFile to theTarget
          end if
        end timeout
      end deliver
      """)

  @discardableResult
  private static func call(_ name: String, _ target: MessageSender.Target, _ values: String...)
    throws -> NSAppleEventDescriptor
  {
    let parameters =
      switch target {
      case .chat(let guid): [guid, "", ""]
      case .person(let address, let asText): ["", address, asText ? "yes" : ""]
      }
    let list = NSAppleEventDescriptor.list()
    for value in parameters + values { list.insert(NSAppleEventDescriptor(string: value), at: 0) }
    // An event of class 'ascr' and ID 'psbr' calls the handler that 'snam' names, in lower case.
    let event = NSAppleEventDescriptor(
      eventClass: 0x6173_6372, eventID: 0x7073_6272, targetDescriptor: nil, returnID: -1,
      transactionID: 0)
    event.setDescriptor(NSAppleEventDescriptor(string: name), forKeyword: 0x736E_616D)
    event.setDescriptor(list, forKeyword: 0x2D2D_2D2D)
    var error: NSDictionary?
    guard let result = script?.executeAppleEvent(event, error: &error), error == nil else {
      let silent = error?[NSAppleScript.errorNumber] as? Int == Int(errAETimeout)
      // A message that got no answer may still have gone out.
      throw silent && name == "resolve" ? MessageSender.Failure.notResponding : .unconfirmed
    }
    return result
  }
}
