import Foundation
import SQLite3

@main
struct AppleMessagesTests {
  static func timeline(_ folder: URL) throws {
    let (url, write) = try database(folder)
    try write("""
      INSERT INTO chat VALUES ('room',NULL,'person',NULL,45);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500)
      INSERT INTO message(guid,text,date) SELECT 'id'||i,'hello',
        CASE WHEN i<=250 THEN 600000000000000000 ELSE 700000000000000000 END FROM n;
      INSERT INTO chat_message_join SELECT 1,rowid,date FROM message;
      UPDATE message SET is_spam=1 WHERE rowid=251;
      UPDATE message SET is_from_me=1,is_delivered=1 WHERE rowid=292;
      """)
    let source = try AppleMessages(url: url)
    let months = try source.months(chat: 1)
    precondition(months.map(\.guid) == ["id1","id252"])
    try write("DELETE FROM chat_message_join WHERE message_id=499")
    let refreshed = try source.months(chat: 1, refreshing: months)
    precondition(refreshed.map(\.activity) == [250,249])
    let window = try source.messages(chat: 1, around: months[1].guid)
    precondition(window[39].row == 252 && window[40].row == 250)
    let newer = try source.messages(chat: 1, after: Int64(window[0].sortDate)!, row: window[0].row)
    precondition(newer.first?.row == 292 && newer.last?.row == 372)
    precondition(newer.first?.delivery == "delivered")
    let older = try source.messages(chat: 1, before: Int64(window[79].sortDate)!, row: window[79].row)
    precondition(older.first?.row == window[80].row)
  }

  static func reader(_ folder: URL) throws {
    let (url, write) = try database(folder)
    try write(
      """
      INSERT INTO chat VALUES ('room',NULL,'person@example.org','a05364e8-47a5-4110-88f7-e092de0704f2',45);
      INSERT INTO handle VALUES ('person');
      INSERT INTO chat_handle_join VALUES (1,1);
      INSERT INTO message(guid,text) VALUES ('first','repeat'),('second','repeat');
      INSERT INTO chat_message_join(chat_id,message_id) VALUES (1,1),(1,2);
      """)
    let source = try AppleMessages(url: url)
    let direct = try source.directChat(MessageAddress("Person@Example.org")!)
    precondition(direct?.guid == "room")
    let missing = try source.directChat(MessageAddress("new@example.org")!)
    precondition(missing == nil)
    let history = try source.messages(chat: 1, before: .max, row: .max)
    precondition(history.map(\.id) == ["second", "first"])

    let changed = DispatchSemaphore(value: 0)
    let monitor = try AppleMessagesMonitor(url: url, queue: DispatchQueue(label: "incoming")) {
      result in
      do {
        let reader = try result.get()
        let row = try reader.messages(chat: 1, before: .max, row: .max).first
        precondition(row?.text == "hello!" && row?.attachments.map(\.name) == ["photo.jpg"])
        changed.signal()
      } catch { fatalError("Could not read new message: \(error)") }
    }
    try withExtendedLifetime(monitor) {
      let typed =
        Data([4, 11]) + Data("streamtypedNSString".utf8) + Data([1, 148, 132, 1, 43, 6])
        + Data("hello!".utf8)
      let hex = typed.map { String(format: "%02x", $0) }.joined()
      try write(
        """
        BEGIN;
        INSERT INTO message(rowid,guid,attributedBody,cache_has_attachments) VALUES (300,'third',X'\(hex)',1);
        INSERT INTO chat_message_join(chat_id,message_id) VALUES (1,300);
        INSERT INTO attachment(transfer_name) VALUES ('photo.jpg');
        INSERT INTO message_attachment_join VALUES (300,1);
        COMMIT;
        """)
      precondition(changed.wait(timeout: .now() + 4) == .success, "Missed a committed WAL update")
    }
    let chats = try source.conversations()
    precondition(chats.map(\.title) == ["person"])
    precondition(chats.first?.preview == nil)
    let preview = try source.conversations(previews: true).first?.preview
    precondition(preview?.guid == "third" && preview?.text == "hello!")
    try write("UPDATE message SET date_retracted=1 WHERE rowid=300")
    let retracted = try source.conversations(previews: true)
    precondition(retracted.first?.preview == nil)
    try write("UPDATE message SET date_retracted=0 WHERE rowid=300")
    let route = try source.target(chat: 1, route: chats[0].route!)
    precondition(route.guid == "room" && route.address == "person@example.org")
    do {
      _ = try source.target(chat: 1, route: UUID())
      fatalError("Accepted a reused chat id")
    } catch AppleMessages.ReadError.invalidRecord {}
    let latest = try source.messages(chat: 1, before: .max, row: .max)
    precondition(latest.first?.attachments.map(\.name) == ["photo.jpg"])
    let earlier = try source.messages(chat: 1, before: 0, row: 300)
    precondition(earlier.map(\.id) == ["second", "first"])
    try write("""
      UPDATE message SET is_from_me=1, date_read=5, thread_originator_guid='first' WHERE rowid=300;
      INSERT INTO message(rowid,guid,associated_message_guid,associated_message_type,handle_id,date,is_from_me,text)
      VALUES(301,'heart','bp:third',2000,1,201,0,'Loved a message'),
        (302,'undo','bp:third',3000,1,202,0,'Removed a reaction'),
        (303,'thumb','bp:third',2001,2,203,0,'Liked a message');
      INSERT INTO chat_message_join VALUES(1,301,1),(1,302,2),(1,303,3);
      """)
    let item = try source.messages(chat: 1, before: .max, row: .max).first
    precondition(item?.reactions == ["👍"] && item?.delivery == "read" && item?.quote == "repeat")
    let withdrawal = try PropertyListSerialization.data(
      fromPropertyList: ["otr": ["0": [:] as [String: String]], "rp": [0]] as [String: Any],
      format: .binary, options: 0)
    let bytes = withdrawal.map { String(format: "%02x", $0) }.joined()
    try write(
      "UPDATE message SET date_edited=1, message_summary_info=X'\(bytes)' WHERE guid='second'")
    let matches = try source.search("REP", chat: 1)
    precondition(matches.map(\.guid) == ["first"])
    let global = try source.search("hello", chat: nil)
    precondition(global.first?.guid == "third")
    let unsent = try source.messages(chat: 1, before: 0, row: 300).first
    precondition(unsent?.id == "second" && unsent?.withdrawn == true && unsent?.text == nil)
    try write("""
      UPDATE message SET date=100, is_from_me=0 WHERE rowid=1;
      UPDATE message SET date=200, is_from_me=1 WHERE rowid=300;
      """)
    let unread = try source.conversations()
    precondition(unread.first?.unreadAt == Date.timeIntervalBetween1970AndReferenceDate + 100)
    try write("UPDATE message SET is_read=1 WHERE rowid=1")
    let read = try source.conversations(previews: true)
    precondition(read.first?.unreadAt == nil)
  }

  /// Group changes, app cards and rows that Messages keeps without anything to show.
  static func withoutWords(_ folder: URL) throws {
    let (url, write) = try database(folder)
    func hex(_ value: Any) throws -> String {
      try PropertyListSerialization.data(fromPropertyList: value, format: .binary, options: 0)
        .map { String(format: "%02x", $0) }.joined()
    }
    let card = try NSKeyedArchiver.archivedData(
      withRootObject: [
        "an": "Chess", "ldtext": "Your move", "URL": URL(string: "data:,")!,
      ] as NSDictionary, requiringSecureCoding: true
    ).map { String(format: "%02x", $0) }.joined()
    try write(
      """
      INSERT INTO chat VALUES ('group',NULL,'chat1','\(UUID())',43);
      INSERT INTO handle VALUES ('ann@example.org'),('bob@example.org');
      INSERT INTO chat_handle_join VALUES (1,1),(1,2);
      INSERT INTO message(rowid,guid,item_type,handle_id,other_handle,group_action_type,group_title,message_summary_info)
        VALUES (1,'removed',1,0,2,1,NULL,X'\(try hex(["uat": true]))'),(2,'named',2,0,0,0,'Trip',NULL),
          (3,'left',3,1,0,0,NULL,NULL),(4,'nothing',3,1,0,3,NULL,NULL);
      INSERT INTO message(rowid,guid,handle_id,text,balloon_bundle_id,payload_data)
        VALUES (5,'words',1,'hello',NULL,NULL),(6,'empty',1,NULL,NULL,NULL),
          (7,'lost file',1,char(65532),NULL,NULL),(8,'card',1,char(65533),'chess',X'\(card)');
      INSERT INTO chat_message_join(chat_id,message_id) SELECT 1,rowid FROM message;
      """)
    let source = try AppleMessages(url: url)
    let rows = try source.messages(chat: 1, before: .max, row: .max).reversed()
    precondition(rows.map(\.id) == ["removed", "named", "left", "words", "lost file", "card"])
    precondition(rows.map(\.text) == [nil, nil, nil, "hello", "📎", "Chess · Your move"])
    let events = rows.prefix(3)
    precondition(events.map { $0.event?.kind } == ["removed", "named", "left"])
    precondition(events.map { $0.event?.subject } == ["bob@example.org", "Trip", nil])
    precondition(events.map(\.outgoing) == [false, true, false])
    precondition(events.map(\.sender) == [nil, nil, "ann@example.org"])
    let preview = try source.conversations(previews: true).first?.preview
    precondition(preview?.text == "Chess · Your move")
    try write("DELETE FROM chat_message_join WHERE message_id > 5")
    let bare = try source.conversations(previews: true).first?.preview
    precondition(bare?.text == "hello")
  }

  /// Stands in for Messages: it writes the rows that Messages would, and sends nothing.
  final class Phone {
    enum Outcome { case works, waits, refused, offline, converted, lost }
    var outcome = Outcome.works
    var texts = true
    var known: Set<String> = []
    var sent: [String] = []
    let write: (String) throws -> Void
    init(_ write: @escaping (String) throws -> Void) { self.write = write }

    func resolve(_ target: MessageSender.Target) throws -> String {
      switch target {
      case .chat(let guid) where known.contains(guid): return guid
      case .person(let address, let asText) where texts || !asText:
        return address.contains("@") || address.hasPrefix("+") ? address : "+1" + address
      default: throw MessageSender.Failure.unconfirmed
      }
    }

    func deliver(_ part: MessageSender.Part, to target: MessageSender.Target) throws {
      guard case .person(let address, let asText) = target else { fatalError("Sent to a chat") }
      sent.append(asText ? "SMS" : "iMessage")
      if outcome == .lost { return }
      let error = asText || outcome == .works || outcome == .waits ? 0 : outcome == .offline ? 9 : 22
      var words = "NULL"
      if case .text(let text) = part { words = "'\(text)'" }
      let id = sent.count
      try write(
        """
        BEGIN;
        INSERT INTO chat SELECT 'any;-;\(address)',NULL,'\(address)','\(UUID())',45
          WHERE NOT EXISTS (SELECT 1 FROM chat WHERE chat_identifier='\(address)');
        INSERT INTO message(rowid,guid,is_from_me,service,text,error,is_sent)
          VALUES (\(id),'m\(id)',1,'\(asText ? "SMS" : "iMessage")',\(words),\(error),\(error == 0 && outcome != .waits ? 1 : 0));
        INSERT INTO chat_message_join SELECT rowid,\(id),\(id) FROM chat WHERE chat_identifier='\(address)';
        COMMIT;
        """)
      if case .file(let url) = part {
        try write(
          """
          INSERT INTO attachment(rowid,transfer_name,filename) VALUES (\(id),'photo','\(url.path)');
          INSERT INTO message_attachment_join VALUES (\(id),\(id));
          """)
      }
      if outcome == .converted, !asText {
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(20)) {
          try! self.write("UPDATE message SET service='SMS', error=0, is_sent=1 WHERE rowid=\(id)")
        }
      }
    }
  }

  @MainActor static func sender(_ folder: URL) async throws {
    typealias Case = (
      outcome: Phone.Outcome, address: String, texts: Bool, sent: [String],
      failure: MessageSender.Failure?
    )
    let cases: [Case] = [
      (.works, "4155550142", true, ["iMessage", "iMessage"], nil),
      (.waits, "4155550142", true, ["iMessage", "iMessage"], nil),
      (.offline, "4155550142", true, ["iMessage", "iMessage"], nil),
      (.converted, "4155550142", true, ["iMessage", "iMessage"], nil),
      (.refused, "4155550142", true, ["iMessage", "SMS", "SMS"], nil),
      (.refused, "ann@example.org", true, ["iMessage", "iMessage"], nil),
      (.refused, "4155550142", false, ["iMessage"], .needsTextForwarding),
      (.lost, "4155550142", true, ["iMessage"], .unconfirmed),
    ]
    for (index, test) in cases.enumerated() {
      let (url, write) = try database(folder.appendingPathComponent("send\(index)"))
      let phone = Phone(write)
      (phone.outcome, phone.texts) = (test.outcome, test.texts)
      let source = try AppleMessages(url: url)
      let sender = MessageSender(
        messages: source, resolve: phone.resolve, deliver: phone.deliver,
        second: .milliseconds(10))
      let parts: [MessageSender.Part] = [.text("hello"), .file(folder.appendingPathComponent("a.jpg"))]
      func send() async -> (thread: String?, failure: MessageSender.Failure?) {
        do {
          return (try await sender.send(parts, chat: nil, guid: nil, address: test.address), nil)
        } catch { return (nil, error as? MessageSender.Failure) }
      }
      let result = await send()
      precondition(phone.sent == test.sent, "\(test.outcome) sent \(phone.sent)")
      precondition(result.failure == test.failure, "\(test.outcome) ended \(String(describing: result.failure))")
      guard test.outcome == .refused, test.address != "ann@example.org" else { continue }
      let shown = try source.messages(chat: 1, before: .max, row: .max)
      if test.texts {
        precondition(result.thread?.hasPrefix("conversation:apple:1:") == true)
        precondition(shown.map(\.id) == ["m3", "m2"], "Showed the failed copy")
      } else {
        precondition(shown.map(\.delivery) == ["failed"])
      }
      // A number that iMessage refused once gets text messages at once.
      (phone.texts, phone.sent) = (true, Array(repeating: "", count: 10))
      let again = await send()
      precondition(again.failure == nil && phone.sent.suffix(2) == ["SMS", "SMS"])
    }

    // Messages can forget a group, which nobody's address can stand in for.
    let (url, write) = try database(folder.appendingPathComponent("group"))
    let phone = Phone(write)
    let sender = MessageSender(
      messages: try AppleMessages(url: url), resolve: phone.resolve, deliver: phone.deliver)
    do {
      _ = try await sender.send([.text("hello")], chat: 1, guid: "group", address: nil)
      fatalError("Sent to an unknown group")
    } catch MessageSender.Failure.unreachable { precondition(phone.sent.isEmpty) }
  }

  static func addresses() {
    func same(_ a: String, _ b: String) -> Bool {
      MessageAddress(a)!.matches(MessageAddress(b)!)
    }
    precondition(MessageAddress("+44 (0)20 7946 0958")?.value == "+442079460958")
    precondition(MessageAddress(MessageAddress("(415) 555-0142")!.value)?.value == "4155550142")
    precondition(same("\u{202a}(415)\u{a0}555\u{2011}0142\u{202c}", "+14155550142"))
    precondition(same("020 7946 0958", "+442079460958") && same("Ann@Example.org", "ann@example.org"))
    precondition(!same("555-0142", "+14155550142") && !same("22395", "+14155522395"))
    precondition(MessageAddress("Ann 2") == nil && MessageAddress("12") == nil)
  }

  /// A database with the parts of Messages' own that the reader uses.
  static func database(_ folder: URL) throws -> (URL, (String) throws -> Void) {
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let url = folder.appendingPathComponent("chat.db")
    var db: OpaquePointer?
    guard sqlite3_open(url.path, &db) == SQLITE_OK else {
      throw AppleMessages.ReadError.inaccessible
    }
    func write(_ sql: String) throws {
      let code = sqlite3_exec(db, sql, nil, nil, nil)
      if code != SQLITE_OK { throw AppleMessages.ReadError.query(code) }
    }
    try write(
      """
      PRAGMA journal_mode=WAL;
      CREATE TABLE message(guid,handle_id,is_from_me,service,date DEFAULT 0,text,attributedBody,
        is_read DEFAULT 0,item_type DEFAULT 0,is_finished DEFAULT 1,is_system_message DEFAULT 0,
        date_edited DEFAULT 0,message_summary_info,date_retracted DEFAULT 0,thread_originator_guid,
        associated_message_guid,associated_message_type,associated_message_emoji,
        cache_has_attachments,is_expirable DEFAULT 0,is_spam DEFAULT 0,balloon_bundle_id,payload_data,
        error DEFAULT 0,is_sent,is_delivered,date_delivered,date_read,expressive_send_style_id,
        group_action_type,group_title,other_handle,share_status,share_direction,message_action_type);
      CREATE TABLE chat(guid,display_name,chat_identifier,group_id,style);
      CREATE TABLE handle(id);
      CREATE TABLE chat_message_join(chat_id,message_id,message_date DEFAULT 0);
      CREATE TABLE chat_handle_join(chat_id,handle_id);
      CREATE TABLE message_attachment_join(message_id,attachment_id);
      CREATE TABLE attachment(transfer_name,mime_type,uti,total_bytes,filename);
      """)
    return (url, write)
  }

  static func main() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    try timeline(directory.appendingPathComponent("timeline"))
    try reader(directory.appendingPathComponent("reader"))
    try withoutWords(directory.appendingPathComponent("events"))
    addresses()
    try await sender(directory)
    print("Apple Messages passed")
  }
}
