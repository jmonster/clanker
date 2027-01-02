import AppKit
import Foundation
import SQLite3

enum Handoff {
  enum Failure: Error { case inUse, clone, invalid }
  struct Runtime: Decodable { let pid: Int32 }

  /// Before Clanker opens its data: on a first launch, offers what T3 Code has on this Mac.
  @MainActor static func open(home: URL) -> Bool {
    do {
      try prepare(home: home)
      return true
    } catch Failure.inUse {
      ask("Quit T3 Code first", "Then open Clanker again.")
    } catch {
      ask(
        "Could not import from T3 Code",
        "Nothing was changed. Open Clanker again to retry or start fresh.")
    }
    return false
  }

  /// Whether the first button was chosen.
  @MainActor @discardableResult
  private static func ask(
    _ title: LocalizedStringResource, _ text: LocalizedStringResource,
    buttons: [LocalizedStringResource] = []
  ) -> Bool {
    NSApplication.shared.setActivationPolicy(.accessory)
    // VoiceOver reads nothing of an app that hasn't finished launching.
    NSApplication.shared.finishLaunching()
    NSApplication.shared.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = String(localized: title)
    alert.informativeText = String(localized: text)
    let app = Bundle.main.bundleURL.appendingPathComponent("../../..").standardizedFileURL
    alert.icon = NSWorkspace.shared.icon(forFile: app.path)
    for button in buttons { alert.addButton(withTitle: String(localized: button)) }
    return alert.runModal() == .alertFirstButtonReturn
  }

  @MainActor private static func prepare(home: URL) throws {
    let files = FileManager.default
    let source = home.appendingPathComponent(".t3/userdata")
    let destination = home.appendingPathComponent(".clanker")
    func requireStopped() throws {
      guard
        NSRunningApplication.runningApplications(withBundleIdentifier: "com.t3tools.t3code").isEmpty
      else { throw Failure.inUse }
      let runtime = source.appendingPathComponent("server-runtime.json")
      if let data = try? Data(contentsOf: runtime),
        let server = try? JSONDecoder().decode(Runtime.self, from: data),
        server.pid > 0, kill(server.pid, 0) == 0 || errno == EPERM
      {
        throw Failure.inUse
      }
    }
    if files.fileExists(atPath: destination.path) {
      // An imported copy has the original's identity, so only one of them may run.
      if files.contentsEqual(
        atPath: source.appendingPathComponent("environment-id").path,
        andPath: destination.appendingPathComponent("userdata/environment-id").path)
      {
        try requireStopped()
      }
      return
    }
    guard files.fileExists(atPath: source.appendingPathComponent("statev2.sqlite").path),
      ask(
        "Import from T3 Code?",
        "Clanker can copy your chats, projects and settings. T3 Code keeps its own. You can only do this now.",
        buttons: ["Import", "Start Fresh"])
    else { return }
    try requireStopped()
    try clone(home: home, source: source, destination: destination, requireStopped: requireStopped)
  }

  static func clone(home: URL, source: URL, destination: URL, requireStopped: () throws -> Void)
    throws
  {
    let files = FileManager.default
    // Stage on the destination volume. The database, WAL and identity must move together.
    let stage = home.appendingPathComponent(".clanker-import-" + UUID().uuidString)
    try files.createDirectory(
      at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? files.removeItem(at: stage) }
    func copy(_ from: URL, to folder: String, skipping: Set<String>) throws {
      let target = stage.appendingPathComponent(folder)
      try files.createDirectory(
        at: target, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
      let sources = try files.contentsOfDirectory(at: from, includingPropertiesForKeys: nil)
        .filter {
          !skipping.contains($0.lastPathComponent) && !$0.lastPathComponent.hasPrefix("Singleton")
        }
      if sources.isEmpty { return }
      let cp = Process()
      cp.executableURL = URL(fileURLWithPath: "/bin/cp")
      cp.arguments = ["-cRp"] + sources.map(\.path) + [target.path]
      try cp.run()
      cp.waitUntilExit()
      guard cp.terminationStatus == 0 else { throw Failure.clone }
    }
    try copy(
      source, to: "userdata",
      skipping: [
        "server-runtime.json", "server-owner.sqlite", "server-owner.sqlite-journal",
        "statev2.sqlite-shm",
        "logs", "browser-artifacts", "shell-environment-cache.json",
      ])
    let profile = home.appendingPathComponent("Library/Application Support/t3code-v2")
    if files.fileExists(atPath: profile.path) {
      try copy(
        profile, to: "t3code-v2",
        skipping: [
          "Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "Crashpad",
          "DevToolsActivePort",
        ])
    }
    try requireStopped()
    try validate(stage.appendingPathComponent("userdata/statev2.sqlite"))
    guard renamex_np(stage.path, destination.path, UInt32(RENAME_EXCL)) == 0 else {
      throw Failure.clone
    }
  }

  private static func validate(_ file: URL) throws {
    var db: OpaquePointer?
    defer { sqlite3_close(db) }
    guard
      sqlite3_open_v2(file.path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW, nil)
        == SQLITE_OK,
      sqlite3_exec(
        db, "SELECT thread_id FROM orchestration_v2_projection_threads LIMIT 1", nil, nil, nil)
        == SQLITE_OK
    else { throw Failure.invalid }
  }
}
