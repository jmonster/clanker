import Foundation
import SQLite3
import UniformTypeIdentifiers

final class AppleMessages {
  struct Attachment: Encodable {
    let id: Int64
    let name: String
    let mime: String
    let size: Int64

    var isPluginPayload: Bool { name.hasSuffix(AppleMessages.pluginPayload) }
  }
  struct LinkPreview: Encodable {
    let url: String
    let title: String?
    let summary: String?
    let image: Int64?

    static func decode(_ bytes: UnsafeRawBufferPointer, files: [Attachment]) -> LinkPreview? {
      guard let link = LinkArchive.decode(bytes), let url = link.url else { return nil }
      let payloads = files.filter(\.isPluginPayload)
      return LinkPreview(
        url: url.absoluteString, title: link.title, summary: link.summary,
        image: link.image.flatMap { payloads.indices.contains($0) ? payloads[$0].id : nil })
    }
  }

  /// A change to a conversation, which Messages words itself.
  struct Event: Encodable {
    let kind: String
    /// The person added or removed, or the conversation's new name.
    var subject: String?
  }

  struct Month: Encodable {
    let date: Double
    let guid: String
    let activity: Int64
    let start: Int64

    private enum CodingKeys: CodingKey { case date, guid, activity }
  }

  struct Message: Encodable {
    let row: Int64
    let sortDate: String
    let id: String
    let chat: String
    var title: String
    let date: Double
    var sender: String?
    var outgoing: Bool
    var addresses: [String]?
    var months: [Month]?
    var event: Event?
    var withdrawn = false
    var text: String?
    var quote: String?
    var reactions: [String] = []
    var delivery: String?
    var edited = false
    var effect: String?
    /// How the user's own message went, when that was not iMessage.
    var service: String?
    var attachments: [Attachment] = []
    var linkPreview: LinkPreview?
  }

  enum ReadError: Error {
    case inaccessible, invalidRecord
    case query(Int32)
  }

  static let source = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Messages/chat.db")
  private static let pluginPayload = ".pluginPayloadAttachment"
  private static let linkCard = "com.apple.messages.URLBalloonProvider"

  /// What a change to a group is, by Messages' own number for it. It has no words for the others.
  private static let groupChanges: [Int64: String] = [
    0: "left", 1: "photo", 2: "photoRemoved", 4: "background", 5: "background",
    6: "backgroundRemoved",
  ]

  /// Messages also keeps rows that it never shows: reactions, changes it has no words for, and
  /// messages whose content is gone.
  private static let shown = """
    m.is_spam = 0 AND COALESCE(m.associated_message_type, 0) NOT BETWEEN 2000 AND 2006
      AND COALESCE(m.associated_message_type, 0) NOT BETWEEN 3000 AND 3006
      AND CASE m.item_type
        WHEN 0 THEN m.text <> '' OR m.attributedBody IS NOT NULL OR m.payload_data IS NOT NULL
          OR m.date_retracted > 0 OR m.date_edited > 0 OR m.is_expirable <> 0
          OR EXISTS (SELECT 1 FROM message_attachment_join f JOIN attachment a ON a.ROWID = f.attachment_id
                     WHERE f.message_id = m.ROWID AND COALESCE(a.transfer_name, '') NOT LIKE '%\(pluginPayload)')
        WHEN 1 THEN m.other_handle > 0
        WHEN 3 THEN m.group_action_type IN (\(groupChanges.keys.map(String.init).joined(separator: ", ")))
        WHEN 5 THEN m.message_action_type = 0
        ELSE m.item_type IN (2, 4) END
    """

  /// An iMessage that failed before `MessageSender` sent the same words as a text message.
  private static let superseded = """
    m.error <> 0 AND m.is_from_me = 1 AND m.service = 'iMessage' AND m.text <> char(65532) AND EXISTS (
      SELECT 1 FROM chat_message_join k JOIN message n ON n.ROWID = k.message_id
      WHERE k.chat_id = j.chat_id AND k.message_date BETWEEN j.message_date AND j.message_date + 60000000000
        AND n.is_from_me = 1 AND n.service <> 'iMessage' AND n.error = 0 AND n.text = m.text)
    """

  /// The columns that `Statement.content` reads.
  private static let content = """
    m.text, CASE WHEN COALESCE(m.text, '') = '' OR m.date_edited > 0 THEN CAST(m.attributedBody AS BLOB) END,
      CASE WHEN m.date_edited > 0 THEN CAST(m.message_summary_info AS BLOB) END,
      NULLIF(m.balloon_bundle_id, '\(linkCard)'),
      CASE WHEN m.balloon_bundle_id <> '\(linkCard)' AND length(m.payload_data) <= 1048576 THEN m.payload_data END,
      m.date_retracted > 0 OR m.is_expirable <> 0
    """

  private let db: OpaquePointer
  private let page: Statement
  private let forward: Statement
  private let files: Statement
  private let reactions: Statement
  private let parent: Statement
  private let members: Statement
  private let watermark: Statement
  private let versionQuery: Statement

  init(url: URL = source) throws {
    var handle: OpaquePointer?
    guard sqlite3_open_v2(url.path, &handle, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let handle
    else {
      sqlite3_close(handle)
      throw ReadError.inaccessible
    }
    db = handle
    sqlite3_busy_timeout(handle, 1500)
    do {
      watermark = try Statement(handle, "SELECT COALESCE(MAX(ROWID), 0) FROM message")
      versionQuery = try Statement(handle, "PRAGMA data_version")
      func readPage(_ comparison: String, _ order: String) throws -> Statement {
        try Statement(handle,
          """
          SELECT \(Self.content), m.ROWID, m.guid, c.guid, NULLIF(c.display_name, ''), c.chat_identifier,
                 h.id, m.is_from_me, m.service, m.date, j.message_date, m.thread_originator_guid,
                 CASE WHEN m.balloon_bundle_id = '\(Self.linkCard)' AND length(m.payload_data) <= 1048576
                      THEN m.payload_data END,
                 m.error, m.is_sent, m.is_delivered, m.date_delivered, m.date_read, m.date_edited,
                 m.expressive_send_style_id, m.item_type, m.group_action_type, m.group_title, o.id,
                 m.share_status, m.share_direction,
                 CASE WHEN m.item_type <> 0 THEN CAST(m.message_summary_info AS BLOB) END
          FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID
          JOIN chat c ON c.ROWID = j.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id
          LEFT JOIN handle o ON o.ROWID = m.other_handle
          WHERE \(Self.shown) AND NOT COALESCE((\(Self.superseded)), 0)
            AND j.chat_id = ? AND (j.message_date, j.message_id) \(comparison) (?, ?)
          ORDER BY j.message_date \(order), j.message_id \(order) LIMIT ?
          """)
      }
      page = try readPage("<", "DESC")
      forward = try readPage(">", "ASC")
      parent = try Statement(handle, """
        SELECT \(Self.content) FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID
        WHERE m.guid = ? AND j.chat_id = ? AND m.is_spam = 0
        """)
      // The associated-message index is keyed by part prefix and GUID. Avoid a
      // scan of every reaction in the account for each row of a history page.
      reactions = try Statement(handle, """
        WITH RECURSIVE part(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM part WHERE n < ?2)
        SELECT r.associated_message_type,r.associated_message_emoji,r.is_from_me,r.handle_id,r.associated_message_guid
        FROM message r
        WHERE r.associated_message_guid IN (
          SELECT ?1 UNION ALL SELECT 'bp:'||?1 UNION ALL SELECT 'p:a/'||?1
          UNION ALL SELECT 'p:'||n||'/'||?1 FROM part
        ) AND r.is_spam=0 AND r.date_retracted=0
        ORDER BY r.date,r.ROWID
        """)
      files = try Statement(
        handle,
        """
        SELECT a.ROWID, COALESCE(a.transfer_name, a.mime_type, a.uti, 'file'), a.mime_type, a.total_bytes
        FROM message_attachment_join j JOIN attachment a ON a.ROWID = j.attachment_id
        WHERE j.message_id = ? ORDER BY j.attachment_id
        """)
      members = try Statement(
        handle,
        """
        SELECT h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id
        WHERE j.chat_id = ? ORDER BY h.id
        """)
    } catch {
      sqlite3_close_v2(handle)
      throw error
    }
  }

  deinit { sqlite3_close_v2(db) }

  private func scalar(_ statement: Statement) throws -> Int64 {
    try statement.start()
    defer { statement.reset() }
    guard try statement.next() else { throw ReadError.invalidRecord }
    return statement.number(0)
  }

  func version() throws -> Int64 { try scalar(versionQuery) }
  func latest() throws -> Int64 { try scalar(watermark) }

  struct Conversation: Encodable {
    let chat: Int64
    let route: UUID?
    var title: String
    let date: Double
    let unreadAt: Double?
    let preview: Preview?

    struct Preview: Encodable {
      let guid: String
      let text: String
    }
  }

  func conversations(previews: Bool = false) throws -> [Conversation] {
    let rows = try Statement(
      db,
      """
      SELECT \(previews ? Self.content : "NULL, NULL, NULL, NULL, NULL, NULL"), c.ROWID,
        COALESCE(NULLIF(c.display_name, ''), (
          SELECT group_concat(h.id, ', ') FROM chat_handle_join ch
          JOIN handle h ON h.ROWID = ch.handle_id WHERE ch.chat_id = c.ROWID
        ), c.chat_identifier, c.guid), m.date, c.group_id, unread.latest,
        m.guid, m.expressive_send_style_id
      FROM chat c JOIN message m ON m.ROWID = (
        SELECT j.message_id FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id
        WHERE j.chat_id = c.ROWID AND m.item_type = 0 AND \(Self.shown)
        ORDER BY j.message_date DESC, j.message_id DESC LIMIT 1)
      LEFT JOIN (
        SELECT j.chat_id, MAX(m.date) AS latest
        FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID
        WHERE m.is_read = 0 AND m.is_from_me = 0 AND m.item_type = 0
          AND m.is_finished = 1 AND m.is_system_message = 0
          AND m.date_retracted = 0 AND m.is_expirable = 0 AND \(Self.shown)
        GROUP BY j.chat_id
      ) unread ON unread.chat_id = c.ROWID
      ORDER BY m.date DESC
      """)
    var chats: [Conversation] = []
    while try rows.next() {
      guard let title = rows.string(7) else { continue }
      var preview: Conversation.Preview?
      let content = rows.content(0)
      if previews, !content.withdrawn, rows.string(12)?.hasSuffix("invisibleink") != true,
        let guid = rows.string(11)
      {
        let text = (content.text ?? "").prefix(96).split(whereSeparator: \.isWhitespace)
        preview = Conversation.Preview(guid: guid, text: text.isEmpty ? "📎" : text.joined(separator: " "))
      }
      chats.append(
        Conversation(
          chat: rows.number(6), route: rows.string(9).flatMap(UUID.init(uuidString:)), title: title,
          date: Self.timestamp(rows.number(8)),
          unreadAt: rows.number(10) > 0 ? Self.timestamp(rows.number(10)) : nil, preview: preview))
    }
    return chats
  }

  func media(message: Int64, attachment: Int64) throws -> String {
    let file = try Statement(
      db,
      """
      SELECT a.filename FROM attachment a
      JOIN message_attachment_join j ON j.attachment_id=a.ROWID
      JOIN message m ON m.ROWID=j.message_id
      WHERE m.ROWID=? AND a.ROWID=? AND m.is_spam=0 AND m.date_retracted=0 AND m.is_expirable=0
      """)
    try file.start(message, attachment)
    guard try file.next(), let name = file.string(0) else { throw ReadError.invalidRecord }
    let root = Self.source.deletingLastPathComponent().appendingPathComponent("Attachments")
      .resolvingSymlinksInPath()
    let url = URL(fileURLWithPath: (name as NSString).expandingTildeInPath)
      .resolvingSymlinksInPath()
    guard url.path.hasPrefix(root.path + "/"), FileManager.default.isReadableFile(atPath: url.path)
    else { throw ReadError.inaccessible }
    return url.path
  }

  struct DirectChat {
    let chat: Int64
    let guid: String
    let address: String
    let threadId: String
  }

  /// The latest conversation with one person.
  func directChat(_ address: MessageAddress) throws -> DirectChat? {
    let rows = try Statement(
      db,
      """
      SELECT c.ROWID, c.guid, c.chat_identifier, c.group_id FROM chat c
      WHERE c.style = 45 AND c.chat_identifier LIKE '%' || ?
        AND EXISTS (SELECT 1 FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id
                    WHERE j.chat_id = c.ROWID AND m.is_spam = 0)
      ORDER BY (SELECT MAX(message_date) FROM chat_message_join WHERE chat_id = c.ROWID) DESC
      """)
    try rows.start(address.key)
    while try rows.next() {
      if let guid = rows.string(1), let known = rows.string(2),
        MessageAddress(known)?.matches(address) == true,
        let threadId = Self.threadId(rows.number(0), route: rows.string(3))
      {
        return DirectChat(chat: rows.number(0), guid: guid, address: known, threadId: threadId)
      }
    }
    return nil
  }

  private static func threadId(_ chat: Int64, route: String?) -> String? {
    route.flatMap(UUID.init(uuidString:)).map { "conversation:apple:\(chat):\($0.uuidString)" }
  }

  enum Route { case iMessage, text, refused }

  /// How the last message got through to a phone number, or that iMessage has nobody there.
  func route(_ phone: String) throws -> Route? {
    let row = try Statement(
      db,
      """
      SELECT m.error, m.service FROM chat c JOIN chat_message_join j ON j.chat_id = c.ROWID
      JOIN message m ON m.ROWID = j.message_id
      WHERE c.style = 45 AND c.chat_identifier = ? AND m.item_type = 0
        AND (m.error = 0 AND (m.is_from_me = 0 OR m.is_sent = 1) OR m.error BETWEEN 21 AND 23)
      ORDER BY j.message_date DESC LIMIT 1
      """)
    try row.start(phone)
    guard try row.next() else { return nil }
    if row.number(0) != 0 { return .refused }
    return row.string(1)?.hasPrefix("iMessage") == true ? .iMessage : .text
  }

  struct Receipt {
    let threadId: String?
    let error: Int64
    let sent: Bool
  }

  /// The row that Messages made for something just sent; nil while there is none.
  func receipt(
    for part: MessageSender.Part, after row: Int64, chat: Int64?, address: String?
  ) throws -> Receipt? {
    let rows = try Statement(
      db,
      """
      SELECT \(Self.content), c.ROWID, c.group_id, m.error, m.is_sent, (
        SELECT a.filename FROM message_attachment_join f JOIN attachment a ON a.ROWID = f.attachment_id
        WHERE f.message_id = m.ROWID ORDER BY f.attachment_id LIMIT 1)
      FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id
      WHERE m.ROWID > ? AND m.is_from_me = 1 AND m.item_type = 0
        AND (c.ROWID = ? OR c.style = 45 AND c.chat_identifier = ? COLLATE NOCASE)
      ORDER BY m.ROWID DESC
      """)
    try rows.start(row, chat, address)
    while try rows.next() {
      let found =
        switch part {
        case .text(let text):
          rows.content(0).text?.trimmingCharacters(in: .whitespacesAndNewlines)
            == text.trimmingCharacters(in: .whitespacesAndNewlines)
        case .file(let url):
          rows.string(10).map { ($0 as NSString).expandingTildeInPath } == url.path
        }
      if found {
        return Receipt(
          threadId: Self.threadId(rows.number(6), route: rows.string(7)), error: rows.number(8),
          sent: rows.number(9) != 0)
      }
    }
    return nil
  }

  /// Where a conversation goes; `address` is the person in a direct one.
  func target(chat: Int64, route: UUID) throws -> (guid: String, address: String?) {
    let item = try Statement(
      db,
      "SELECT guid, group_id, CASE style WHEN 45 THEN chat_identifier END FROM chat WHERE ROWID = ?")
    try item.start(chat)
    guard try item.next(), let guid = item.string(0), !guid.isEmpty,
      item.string(1).flatMap(UUID.init(uuidString:)) == route
    else { throw ReadError.invalidRecord }
    return (guid, item.string(2))
  }

  func addresses(_ chat: Int64) throws -> [String] {
    try members.start(chat)
    var handles: [String] = []
    while try members.next() {
      if let handle = members.string(0) { handles.append(handle) }
    }
    return handles
  }

  // Seek to one displayable anchor per month. Density includes reactions, so counting
  // can stay on the chat/date index without fetching bodies or joining every message.
  func months(chat: Int64, refreshing previous: [Month] = []) throws -> [Month] {
    let anchor = try Statement(db, """
      SELECT j.message_date, m.guid FROM chat_message_join j JOIN message m ON m.ROWID=j.message_id
      WHERE j.chat_id=? AND j.message_date>=? AND \(Self.shown) AND NOT COALESCE((\(Self.superseded)),0)
      ORDER BY j.message_date,j.message_id LIMIT 1
      """)
    let volume = try Statement(db, """
      SELECT count(*) FROM chat_message_join WHERE chat_id=? AND message_date>=? AND message_date<?
      """)
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(secondsFromGMT: 0)!
    var result = previous
    var start = result.popLast()?.start ?? Int64.min
    while true {
      try anchor.start(chat, start)
      guard try anchor.next(), let guid = anchor.string(1) else { break }
      let raw = anchor.number(0)
      let date = Self.timestamp(raw)
      guard let interval = calendar.dateInterval(of: .month, for: Date(timeIntervalSince1970: date))
      else { break }
      let scale = abs(Double(raw)) > 1e12 ? 1e9 : 1
      let end = Int64(min(
        Double(Int64.max).nextDown, interval.end.timeIntervalSinceReferenceDate * scale))
      guard end > raw else { break }
      let lower = max(Double(Int64.min), interval.start.timeIntervalSinceReferenceDate * scale)
      let monthStart = Int64(lower)
      try volume.start(chat, monthStart, end)
      guard try volume.next() else { break }
      result.append(Month(date: date, guid: guid, activity: volume.number(0), start: monthStart))
      start = end
    }
    return result
  }

  func messages(chat: Int64, around guid: String) throws -> [Message] {
    let key = try Statement(db, """
      SELECT j.message_date,j.message_id FROM message m JOIN chat_message_join j ON j.message_id=m.ROWID
      WHERE m.guid=? AND j.chat_id=? AND \(Self.shown) AND NOT COALESCE((\(Self.superseded)),0)
      """)
    try key.start(guid, chat)
    guard try key.next() else { throw ReadError.invalidRecord }
    let date = key.number(0), row = key.number(1)
    let newer = try read(forward, chat, date, row, 39)
    let older = try read(page, chat, date, row + 1, 81 - Int64(newer.count))
    return newer.reversed() + older
  }

  func messages(chat: Int64, after date: Int64, row: Int64) throws -> [Message] {
    try read(forward, chat, date, row, 81)
  }

  func messages(chat: Int64, before date: Int64, row: Int64) throws -> [Message] {
    try read(page, chat, date, row, 81)
  }

  private func read(
    _ page: Statement, _ chat: Int64, _ date: Int64, _ row: Int64, _ limit: Int64
  ) throws -> [Message] {
    try page.start(chat, date, row, limit)
    defer { page.reset() }
    var messages: [Message] = []
    var title: String?
    while try page.next() {
      guard let id = page.string(7), let guid = page.string(8) else {
        throw ReadError.invalidRecord
      }
      if title == nil {
        let names = try page.string(9) ?? addresses(chat).joined(separator: ", ")
        title = names.isEmpty ? page.string(10) ?? guid : names
      }
      var message = Message(
        row: page.number(6), sortDate: String(page.number(15)), id: id, chat: guid,
        title: title ?? guid, date: Self.timestamp(page.number(14)), sender: page.string(11),
        outgoing: page.number(12) != 0)
      let content = page.content(0)
      if page.number(25) != 0 {
        describeEvent(&message, from: page)
      } else if content.withdrawn {
        message.withdrawn = true
      } else {
        try fill(&message, with: content, chat: chat, from: page)
      }
      messages.append(message)
    }
    return messages
  }

  private func fill(
    _ message: inout Message, with content: Content, chat: Int64, from page: Statement
  ) throws {
    var attachments: [Attachment] = []
    try files.start(message.row)
    while try files.next() { attachments.append(files.attachment(0)) }
    message.attachments = attachments.filter { !$0.isPluginPayload }
    message.linkPreview =
      page.withBlob(17) { LinkPreview.decode($0, files: attachments) }
      ?? content.url.map {
        LinkPreview(url: $0.absoluteString, title: content.text, summary: nil, image: nil)
      }
    if content.url == nil { message.text = content.text }
    if message.text?.isEmpty != false, message.attachments.isEmpty, message.linkPreview == nil {
      message.text = "📎"
    }
    message.quote = try page.string(16).flatMap { try quote($0, chat: chat) }
    message.reactions = try tapbacks(message.id, parts: attachments.count + 1)
    message.edited = page.number(23) > 0
    message.effect = page.string(24)
    if message.outgoing {
      message.service = page.string(13).flatMap { $0.hasPrefix("iMessage") ? nil : $0 }
      message.delivery =
        if page.number(18) != 0 { "failed" }
        else if page.number(22) > 0 { "read" }
        else if page.number(20) != 0 || page.number(21) > 0 { "delivered" }
        else if page.number(19) != 0 { "sent" }
        else { "pending" }
    }
  }

  /// Messages means the user when a change names nobody, unless its summary says that it was
  /// nobody's.
  private func describeEvent(_ message: inout Message, from page: Statement) {
    switch page.number(25) {
    case 1:
      message.event = Event(
        kind: page.number(26) == 0 ? "added" : "removed", subject: page.string(28))
    case 2:
      let name = page.string(27)
      message.event = Event(kind: name == nil ? "unnamed" : "named", subject: name)
    case 3: message.event = Event(kind: Self.groupChanges[page.number(26)] ?? "")
    case 4:
      message.event = Event(kind: page.number(29) == 0 ? "location" : "locationStopped")
      if page.number(30) == 0 { message.sender = nil }
    default: message.event = Event(kind: "audioKept")
    }
    let summary = page.withBlob(31) {
      try? PropertyListSerialization.propertyList(from: Data($0), format: nil) as? [String: Any]
    }
    message.outgoing = message.sender == nil && summary?["uat"] as? Bool != true
  }

  struct Match: Encodable {
    let threadId: String
    let guid: String
    let date: Double
    let count: Int
    let snippet: String?
  }

  // Use the Mac's date index for global hits and the chat join for Find. Decode
  // attributed bodies in the reader, never a second search database.
  func search(_ query: String, chat: Int64?) throws -> [Match] {
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !term.isEmpty else { return [] }
    let order = chat == nil ? "ORDER BY m.date DESC" : "AND j.chat_id=? ORDER BY j.message_date,j.message_id"
    let rows = try Statement(db, """
      SELECT \(Self.content), m.guid, m.date, c.ROWID, c.group_id
      FROM message m JOIN chat_message_join j ON j.message_id=m.ROWID JOIN chat c ON c.ROWID=j.chat_id
      WHERE \(Self.shown) AND NOT COALESCE((\(Self.superseded)),0)
      \(order)
      """)
    if let chat { try rows.start(chat) }
    var matches: [Match] = []
    var seen: Set<Int64> = []
    while try rows.next() {
      let id = rows.number(8)
      if chat == nil && seen.contains(id) { continue }
      guard let text = rows.content(0).text,
        let hit = text.range(of: term, options: .caseInsensitive), let guid = rows.string(6)
      else { continue }
      let route = rows.string(9).flatMap(UUID.init(uuidString:)).map { ":" + $0.uuidString } ?? ""
      var count = 1
      var cursor = hit.upperBound
      if chat != nil {
        while cursor < text.endIndex, let next = text.range(of: term, options: .caseInsensitive, range: cursor..<text.endIndex) {
          count += 1
          cursor = next.upperBound
        }
      }
      let start = text.index(hit.lowerBound, offsetBy: -48, limitedBy: text.startIndex) ?? text.startIndex
      matches.append(Match(threadId: "conversation:apple:\(id)\(route)", guid: guid,
        date: Self.timestamp(rows.number(7)), count: count,
        snippet: chat == nil ? String(text[start...].prefix(240)) : nil))
      if chat == nil {
        seen.insert(id)
        if matches.count == 50 { break }
      }
    }
    return matches
  }

  private func tapbacks(_ guid: String, parts: Int) throws -> [String] {
    try reactions.start(guid, Int64(parts))
    var active: [String: String] = [:]
    let standard = ["❤️", "👍", "👎", "😂", "‼️", "❓"]
    while try reactions.next() {
      let type = reactions.number(0)
      guard (2000...2006).contains(type) || (3000...3006).contains(type) else { continue }
      let author = reactions.number(2) == 1 ? -1 : reactions.number(3)
      let key = "\(author):" + (reactions.string(4) ?? "")
      let index = Int(type % 1000)
      let emoji = index == 6 ? reactions.string(1) : standard[index]
      if type < 3000 { active[key] = emoji }
      else if active[key] == emoji { active.removeValue(forKey: key) }
    }
    return active.values.sorted()
  }

  private func quote(_ guid: String, chat: Int64) throws -> String? {
    try parent.start(guid, chat)
    defer { parent.reset() }
    guard try parent.next() else { return nil }
    let content = parent.content(0)
    guard !content.withdrawn else { return nil }
    return content.text.flatMap { $0.isEmpty ? nil : String($0.prefix(180)) } ?? "📎"
  }

  private static func timestamp(_ date: Int64) -> Double {
    let seconds = Double(date) / (abs(Double(date)) > 1e12 ? 1e9 : 1)
    return seconds + Date.timeIntervalBetween1970AndReferenceDate
  }

  /// What a message says, wherever it is shown.
  private struct Content {
    var text: String?
    var url: URL?
    var withdrawn = false
  }

  private final class Statement {
    private let stmt: OpaquePointer

    init(_ db: OpaquePointer, _ sql: String) throws {
      var result: OpaquePointer?
      guard sqlite3_prepare_v2(db, sql, -1, &result, nil) == SQLITE_OK, let result else {
        throw ReadError.query(sqlite3_errcode(db))
      }
      stmt = result
    }

    deinit { sqlite3_finalize(stmt) }
    func reset() { sqlite3_reset(stmt) }
    func start(_ values: SQLiteValue?...) throws {
      sqlite3_reset(stmt)
      for (i, value) in values.enumerated() {
        let code = value?.bind(to: stmt, at: Int32(i + 1)) ?? sqlite3_bind_null(stmt, Int32(i + 1))
        guard code == SQLITE_OK else { throw ReadError.query(code) }
      }
    }
    func next() throws -> Bool {
      let result = sqlite3_step(stmt)
      switch result {
      case SQLITE_ROW: return true
      case SQLITE_DONE: return false
      default: throw ReadError.query(result)
      }
    }
    func content(_ i: Int32) -> Content {
      let body = withBlob(i + 1) { bytes in
        withBlob(i + 2) { MessageBody(bytes, summary: $0) }
      }
      if body.withdrawn || number(i + 5) != 0 { return Content(withdrawn: true) }
      if let app = string(i + 3) {
        let card = withBlob(i + 4) { MessageCard(app, payload: $0) }
        return Content(text: card.text, url: card.url)
      }
      // U+FFFC stands where an attachment goes.
      return Content(text: (body.text ?? string(i))?.replacingOccurrences(of: "\u{fffc}", with: ""))
    }

    func attachment(_ i: Int32) -> Attachment {
      let name = string(i + 1) ?? "file"
      let mime = string(i + 2) ?? UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType
      return Attachment(id: number(i), name: name, mime: mime ?? "application/octet-stream", size: number(i + 3))
    }
    func number(_ index: Int32) -> Int64 { sqlite3_column_int64(stmt, index) }
    func string(_ index: Int32) -> String? {
      guard let bytes = sqlite3_column_text(stmt, index) else { return nil }
      return String(
        decoding: UnsafeBufferPointer(start: bytes, count: Int(sqlite3_column_bytes(stmt, index))),
        as: UTF8.self)
    }
    func withBlob<T>(_ index: Int32, _ body: (UnsafeRawBufferPointer) -> T) -> T {
      let base = sqlite3_column_blob(stmt, index)
      return body(
        UnsafeRawBufferPointer(start: base, count: Int(sqlite3_column_bytes(stmt, index))))
    }
  }
}

private protocol SQLiteValue {
  func bind(to statement: OpaquePointer, at index: Int32) -> Int32
}

extension Int64: SQLiteValue {
  fileprivate func bind(to statement: OpaquePointer, at index: Int32) -> Int32 {
    sqlite3_bind_int64(statement, index, self)
  }
}

extension String: SQLiteValue {
  fileprivate func bind(to statement: OpaquePointer, at index: Int32) -> Int32 {
    sqlite3_bind_text(statement, index, self, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
  }
}
