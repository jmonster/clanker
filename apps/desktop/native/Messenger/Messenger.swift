import AppKit
import WebKit
import notify

private typealias Object = [String: Any]

// The temporary sign-in session and backup PIN stay in this process.
@MainActor
private final class Login: NSObject, WKNavigationDelegate, NSWindowDelegate {
  private let window = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 860, height: 700),
    styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
  private var result: [String: String]?
  private var failure: Error?

  func run() -> [String: String]? {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let web = WKWebView(frame: .zero, configuration: config)
    web.navigationDelegate = self
    window.isReleasedWhenClosed = false
    window.delegate = self
    window.title = "Facebook Messenger — facebook.com"
    window.contentView = web
    window.center()
    web.load(URLRequest(url: URL(string: "https://www.facebook.com/messages/")!))
    NSApp.runModal(for: window)
    window.orderOut(nil)
    web.stopLoading()
    if let failure { NSAlert(error: failure).runModal() }
    return result
  }

  func windowWillClose(_ notification: Notification) { NSApp.stopModal() }

  func webView(
    _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    guard (error as NSError).code != NSURLErrorCancelled, NSApp.modalWindow === window else {
      return
    }
    failure = error
    NSApp.stopModal()
  }

  private func facebook(_ url: URL?) -> Bool {
    guard let host = url?.host, url?.scheme == "https" else { return false }
    return host == "facebook.com" || host.hasSuffix(".facebook.com")
  }

  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    decisionHandler(
      action.targetFrame?.isMainFrame == false || facebook(action.request.url) ? .allow : .cancel)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard facebook(webView.url), webView.url?.path.hasPrefix("/messages") == true else { return }
    webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] cookies in
      guard let self, NSApp.modalWindow === self.window else { return }
      var session: [String: String] = [:]
      for cookie in cookies
      where [".facebook.com", "facebook.com", "www.facebook.com"].contains(cookie.domain) {
        session[cookie.name] = cookie.value
      }
      guard session["c_user"] != nil, session["xs"] != nil else { return }
      self.result = session
      NSApp.stopModal()
    }
  }
}

@main @MainActor
private final class Messenger {
  private static let shared = Messenger()
  private let setup = Bundle.main.bundleIdentifier?.hasSuffix(".messenger-setup") == true
  private let preferences = UserDefaults(suiteName: "clanker.messenger")!
  private var account: String?
  private var name = ""
  private var state = "loggedOut"
  private var busy = false
  private var started = false
  private var pendingChange: DispatchWorkItem?
  private var connectedAt: Int64?
  private var incoming: [String: Int64] = [:]
  private var token: Int32 = 0
  private let directory = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent(".clanker/messenger")

  static func main() {
    umask(0o077)
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    // Setup and the desktop client must never open two network sessions for the same store.
    do {
      try FileManager.default.createDirectory(
        at: shared.directory, withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
    } catch { exit(1) }
    let lock = open(shared.directory.path, O_RDONLY | O_CLOEXEC)
    guard lock >= 0 else { exit(1) }
    defer { close(lock) }
    if shared.setup {
      if flock(lock, LOCK_EX | LOCK_NB) != 0 {
        notify_post("clanker.messenger.settings")
        return
      }
      app.finishLaunching()
      if FileManager.default.fileExists(
        atPath: shared.directory.appendingPathComponent("app.db").path)
      {
        shared.start()
      } else {
        shared.manage()
        if !shared.busy { return }
      }
      app.run()
      return
    }
    DispatchQueue.global().async {
      while let line = readLine() {
        DispatchQueue.main.async { shared.receive(line) }
      }
      exit(0)
    }
    guard flock(lock, LOCK_EX) == 0 else { exit(1) }
    notify_register_dispatch("clanker.messenger.settings", &shared.token, .main) {
      _ in
      // A modal web view needs the main dispatch queue free for WebKit callbacks.
      RunLoop.main.perform { MainActor.assumeIsolated { shared.manage() } }
    }
    if FileManager.default.fileExists(
      atPath: shared.directory.appendingPathComponent("app.db").path)
    {
      shared.start()
    }
    app.run()
  }

  private func start() {
    guard !started else { return }
    started = true
    var path = Array(directory.path.utf8CString)
    MMStart(&path) { raw in
      guard let raw else { return }
      let data = Data(bytes: raw, count: strlen(raw))
      DispatchQueue.main.async { Messenger.shared.event(data) }
    }
  }

  private var muteKey: String { "muted." + (account ?? "") }
  private var previewKey: String { "previews." + (account ?? "") }

  private func changed() {
    write([
      "account": account ?? "", "previews": preferences.bool(forKey: previewKey),
      "incoming": incoming,
    ])
    incoming.removeAll(keepingCapacity: true)
  }

  private func write(_ object: Object) {
    if setup { return }
    guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
  }

  private func call(_ id: Int, _ method: String, _ params: Object = [:]) {
    let value: Object = ["id": id, "method": method, "params": params]
    guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
    var request = Array(String(decoding: data, as: UTF8.self).utf8CString)
    MMRequest(&request)
  }

  // Positive request IDs belong to the server. Setup and session changes are local only.
  private func receive(_ line: String) {
    guard let request = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? Object,
      let id = request["id"] as? Int, id > 0, let method = request["method"] as? String
    else { return }
    guard let account, request["account"] as? String == account,
      [
        "threads.list", "threads.open", "messages.canFetchOlder", "messages.fetchOlder",
        "messages.send",
        "messages.sendMedia", "media.download",
      ].contains(method)
    else {
      write(["id": id, "failed": true])
      return
    }
    call(id, method, request["params"] as? Object ?? [:])
  }

  private func event(_ data: Data) {
    guard let envelope = try? JSONSerialization.jsonObject(with: data) as? Object else { return }
    if let id = envelope["id"] as? Int {
      if id > 0 {
        if envelope["error"] == nil {
          FileHandle.standardOutput.write(data + Data([10]))
        } else {
          write(["id": id, "failed": true])
        }
        return
      }
      let result = envelope["result"] as? Object
      busy = false
      defer { if setup && !busy { exit(0) } }
      if envelope["error"] != nil {
        alert("Messenger could not complete the request.", ["OK"])
      } else if id == -1 {
        busy = true
        call(-3, "history.status")
      } else if id == -2 {
        changed()
        alert("Messenger history is unlocked.", ["OK"])
      } else if id == -3 {
        panel(restored: result?["ready"] as? Bool == true)
      } else if id == -4 {
        changed()
      }
      return
    }
    switch envelope["event"] as? String {
    case "state":
      guard let value = envelope["data"] as? Object, let status = value["state"] as? String else {
        return
      }
      if status != state {
        incoming.removeAll()
        connectedAt = status == "connected" ? Int64(Date().timeIntervalSince1970 * 1000) : nil
      }
      state = status
      let user = value["account"] as? Object
      name = user?["name"] as? String ?? ""
      account = status == "loggedOut" ? nil : user?["id"] as? String
      if setup && !busy && status != "connecting" {
        busy = true
        RunLoop.main.perform {
          MainActor.assumeIsolated {
            self.busy = false
            self.manage()
            if !self.busy { exit(0) }
          }
        }
      }
      changed()
    case "thread", "threadRemoved", "threadRead", "readReceipt", "message", "messageRemoved",
      "historyMessage":
      if envelope["event"] as? String == "message", !preferences.bool(forKey: muteKey),
        let connectedAt,
        let message = envelope["data"] as? Object,
        message["isFromMe"] as? Bool == false, message["isSystem"] as? Bool == false,
        message["isEdited"] as? Bool == false, message["isUnsent"] as? Bool == false,
        let chat = message["threadID"] as? String, let at = message["timestamp"] as? Int64,
        at >= connectedAt
      {
        incoming[chat] = max(incoming[chat] ?? 0, at)
      }
      guard pendingChange == nil else { return }
      let item = DispatchWorkItem {
        self.pendingChange = nil
        self.changed()
      }
      pendingChange = item
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(200), execute: item)
    default: break
    }
  }

  @discardableResult
  private func alert(
    _ title: String, _ buttons: [String], detail: String = "", accessory: NSView? = nil
  ) -> Int {
    NSApp.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.icon = NSImage(systemSymbolName: "message.fill", accessibilityDescription: nil)
    alert.messageText = title
    alert.informativeText = detail
    for button in buttons { alert.addButton(withTitle: button) }
    alert.accessoryView = accessory
    if let field = accessory as? NSSecureTextField { alert.window.initialFirstResponder = field }
    return alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
  }

  private func manage() {
    if let window = NSApp.modalWindow {
      NSApp.activate(ignoringOtherApps: true)
      window.makeKeyAndOrderFront(nil)
      return
    }
    guard !busy else { return }
    if account != nil {
      busy = true
      call(-3, "history.status")
      return
    }
    let login = Login()
    guard
      alert(
        "Facebook Messenger", ["Sign in", "Cancel"],
        detail:
          "Facebook may restrict your account for using an unofficial client. Clanker stores chats on this Mac. Paired devices with full access can read them."
      ) == 0,
      let session = login.run()
    else { return }
    busy = true
    start()
    call(-1, "login", ["cookies": session])
  }

  private func panel(restored: Bool) {
    let retry = state == "disconnected"
    guard let owner = account else { return }
    let previews = NSButton(checkboxWithTitle: "Show message previews", target: nil, action: nil)
    previews.state = preferences.bool(forKey: previewKey) ? .on : .off
    let alerts = NSButton(checkboxWithTitle: "Notify me of new messages", target: nil, action: nil)
    alerts.state = preferences.bool(forKey: muteKey) ? .off : .on
    let options = NSStackView(views: [alerts, previews])
    options.orientation = .vertical
    options.alignment = .leading
    options.spacing = 8
    options.setFrameSize(options.fittingSize)
    let connection = state == "connected" ? "Connected" : "Waiting for Messenger"
    let summary = restored ? "History is unlocked." : "You can use Messenger without a backup PIN."
    var actions = ["Done", retry ? "Reconnect" : "Load older chats"]
    if !restored && !retry { actions.append("Restore history…") }
    actions.append("Disconnect")
    let choice = alert(
      "Facebook Messenger", actions, detail: "\(name) · \(connection)\n\(summary)",
      accessory: options)
    guard owner == account else { return }
    preferences.set(alerts.state == .off, forKey: muteKey)
    preferences.set(previews.state == .on, forKey: previewKey)
    changed()
    switch choice {
    case 1:
      busy = true
      if retry {
        call(-6, "connection.reconnect")
      } else {
        call(-4, "threads.loadMore")
      }
    case actions.count - 1:
      guard alert("Remove Messenger history from this Mac?", ["Cancel", "Disconnect"]) == 1 else {
        return
      }
      busy = true
      preferences.removeObject(forKey: muteKey)
      preferences.removeObject(forKey: previewKey)
      account = nil
      write(["account": ""])
      call(-5, "logout")
    case 2: restore()
    default: break
    }
  }

  private func restore() {
    let pin = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 250, height: 24))
    guard
      alert(
        "Restore Messenger history", ["Restore", "Later"],
        detail: "Enter your Messenger secure storage PIN to load encrypted chats.", accessory: pin)
        == 0,
      !pin.stringValue.isEmpty
    else { return }
    busy = true
    call(-2, "history.restore", ["pin": pin.stringValue])
    pin.stringValue = ""
  }
}
