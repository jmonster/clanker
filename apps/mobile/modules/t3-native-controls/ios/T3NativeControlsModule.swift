import AVFoundation
import ExpoModulesCore
import Photos
import Security
import UIKit
import UniformTypeIdentifiers
import WidgetKit
import notify

// LegendList mounts only its window of rows. None of their children uses
// removeClippedSubviews, so Fabric's per-commit clip walk can stop here.
final class T3VirtualizedRowView: ExpoView {
  @objc(updateClippedSubviewsWithClipRect:relativeToView:)
  func updateClippedSubviews(_ rect: CGRect, relativeTo view: UIView) {}
}

@ExpoModule("T3NativeControls")
public final class T3NativeControlsModule: Module {
  private let presentationSources = T3PresentationSources()
  private var videoPresentation: T3NativeVideoPresentation?
  private var filePresentation: T3NativeFilePresentation?
  private var imageViewer: T3NativeImageViewer?
  /// The last file preview that closed. Written on main, read synchronously from JS.
  private let filePreviewActivity = NSLock()
  private var finishedFilePreview: String?
  /// Static because React Native hands every reloaded JS instance the original launch options.
  @MainActor private static var consumedLaunchURL: String?
  private var sharedItemsWatch = NOTIFY_TOKEN_INVALID

  public func definition() -> ModuleDefinition {
    Events("videoPlaybackChange", "sharedItemsChange")
    Constants {
      if #available(iOS 26.0, *) {
        return [
          "supportsWorkspaceColumns": NSClassFromString("RNSSplitHostComponentView") != nil,
        ]
      }
      return ["supportsWorkspaceColumns": false]
    }
    View(T3SegmentedControlView.self) {
      ViewName("SegmentedControl")
      Events("onSelectionChange")
      Prop("labels") { (view: T3SegmentedControlView, value: [String]) in view.labels = value }
      Prop("selectedIndex") { (view: T3SegmentedControlView, value: Int) in view.selectedIndex = value }
      Prop("trackColor") { (view: T3SegmentedControlView, value: UIColor) in view.trackColor = value }
      Prop("selectedColor") { (view: T3SegmentedControlView, value: UIColor) in view.selectedColor = value }
      Prop("textColor") { (view: T3SegmentedControlView, value: UIColor) in view.textColor = value }
      Prop("mutedColor") { (view: T3SegmentedControlView, value: UIColor) in view.mutedColor = value }
      Prop("appearance") { (view: T3SegmentedControlView, value: String) in view.appearance = value }
    }

    View(T3SidebarTabBarView.self) {
      ViewName("SidebarTabBar")
      Events("onSelectionChange", "onCompose")
      Prop("tabs") { (view: T3SidebarTabBarView, value: [String]) in view.tabs = value }
      Prop("selectedTab") { (view: T3SidebarTabBarView, value: String) in view.selectedTab = value }
      Prop("tabLabels") { (view: T3SidebarTabBarView, value: [String: String]) in view.tabLabels = value }
      Prop("selectedColor") { (view: T3SidebarTabBarView, value: UIColor) in view.selectedColor = value }
      Prop("showsCompose") { (view: T3SidebarTabBarView, value: Bool) in view.showsCompose = value }
      Prop("composeLabel") { (view: T3SidebarTabBarView, value: String) in view.composeLabel = value }
      Prop("compact") { (view: T3SidebarTabBarView, value: Bool) in view.compact = value }
      Prop("usageIcon") { (view: T3SidebarTabBarView, value: String?) in view.usageIcon = value }
      Prop("selectedUsageIcon") { (view: T3SidebarTabBarView, value: String?) in view.selectedUsageIcon = value }
      Prop("appearance") { (view: T3SidebarTabBarView, value: String) in view.appearance = value }
    }

    Function("usageTabIcon") { (limits: [T3UsageGauge], context: T3UsageGauge) -> String in
      T3UsageTabIcon.uri(limits: limits, context: context)
    }

    View(T3LayoutMetricsView.self) {
      ViewName("LayoutMetrics")
      Events("onMetricsChange")
    }

    View(T3ScrollEdgeBleedView.self) {
      ViewName("ScrollEdgeBleed")
    }

    View(T3TitleMenuTapAreaInstaller.self) {
      ViewName("TitleMenuTapArea")
    }

    View(T3VirtualizedRowView.self) {
      ViewName("VirtualizedRow")
    }

    View(T3PressGuardView.self) {
      ViewName("PressGuard")
    }

    AsyncFunction("messageLinkPreview") { (text: String, promise: Promise) in
      Task { @MainActor in
        promise.resolve(await MessageLink.preview(text))
      }
    }

    // Small items that the user's phones and Macs share through iCloud Keychain.
    AsyncFunction("messageLocation") { (promise: Promise) in
      Task { @MainActor in
        let request = MessageLocation()
        let link = await request.link()
        withExtendedLifetime(request) { promise.resolve(link) }
      }
    }

    AsyncFunction("sharedItems") { (service: String) -> [String] in
      let query = Self.sharedItem(service).merging([
        kSecMatchLimit as String: kSecMatchLimitAll,
        kSecReturnData as String: true,
      ]) { $1 }
      var found: CFTypeRef?
      let status = SecItemCopyMatching(query as CFDictionary, &found)
      if status == errSecItemNotFound { return [] }
      guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
      return (found as? [Data] ?? []).map { String(decoding: $0, as: UTF8.self) }
    }

    OnStartObserving("sharedItemsChange") {
      var known = Self.sharedItemVersions()
      // iOS says this of the whole Keychain, and for what iCloud brings there is nothing else.
      notify_register_dispatch("com.apple.security.keychainchanged", &self.sharedItemsWatch, .main) { [weak self] _ in
        let now = Self.sharedItemVersions()
        for service in Set(known.keys).union(now.keys) where known[service] != now[service] {
          self?.sendEvent("sharedItemsChange", ["service": service])
        }
        known = now
      }
    }

    OnStopObserving("sharedItemsChange") {
      notify_cancel(self.sharedItemsWatch)
      self.sharedItemsWatch = NOTIFY_TOKEN_INVALID
    }

    AsyncFunction("shareItem") { (service: String, account: String, value: String) in
      let item = Self.sharedItem(service).merging([kSecAttrAccount as String: account]) { $1 }
      var current: CFTypeRef?
      let lookup = item.merging([kSecReturnData as String: true]) { $1 }
      var status = SecItemCopyMatching(lookup as CFDictionary, &current)
      // An unchanged item would still go out to every device.
      if status == errSecSuccess, current as? Data == Data(value.utf8) { return }
      let values: [String: Any] = [
        kSecValueData as String: Data(value.utf8),
        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
      ]
      status = status == errSecItemNotFound
        ? SecItemAdd(item.merging(values) { $1 } as CFDictionary, nil)
        : SecItemUpdate(item as CFDictionary, values as CFDictionary)
      guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    AsyncFunction("generateDpopKey") { T3DpopKeys.generate() }

    AsyncFunction("dpopKeyMatches") { (privateKey: Data, publicKey: Data) in
      try T3DpopKeys.matches(privateKey: privateKey, publicKey: publicKey)
    }

    AsyncFunction("signDpop") { (privateKey: Data, signingInput: Data) in
      try T3DpopKeys.sign(privateKey: privateKey, signingInput: signingInput)
    }

    AsyncFunction("compressText") { (text: String) in
      try (Data(text.utf8) as NSData).compressed(using: .lzfse) as Data
    }

    AsyncFunction("decompressText") { (data: Data) in
      String(bytes: try (data as NSData).decompressed(using: .lzfse) as Data, encoding: .utf8)
    }

    AsyncFunction("presentVideo") { (url: URL, title: String, sourceIdentifier: String, identifier: String, promise: Promise) in
      try self.presentVideo(
        url: url,
        title: title,
        sourceIdentifier: sourceIdentifier,
        identifier: identifier,
        promise: promise
      )
    }.runOnQueue(.main)

    AsyncFunction("presentFile") { (url: URL, title: String, sourceIdentifier: String, identifier: String, webLink: Bool, promise: Promise) in
      let file = try self.makeFilePresentation(
        sourceIdentifier: sourceIdentifier, identifier: identifier, promise: promise)
      self.presentFile(file, url: url, title: title, webLink: webLink)
    }.runOnQueue(.main)

    // A nil URL is still resolving in JS and arrives later through updateFile.
    AsyncFunction("presentFiles") { (urls: [URL?], titles: [String], selectedIndex: Int, sourceIdentifiers: [String], identifier: String, promise: Promise) in
      guard !urls.isEmpty, urls.count == titles.count, urls.count == sourceIdentifiers.count,
        urls.indices.contains(selectedIndex)
      else {
        throw URLError(.badURL)
      }
      // A viewer still animating closed must not block the next one, as Quick Look's error alert did.
      self.imageViewer?.finishImmediately()
      guard self.filePresentation == nil, self.videoPresentation == nil,
        let presenter = self.appContext?.utilities?.currentViewController()
      else { throw URLError(.cannotLoadFromNetwork) }
      let viewer = T3NativeImageViewer(
        identifier: identifier, sources: self.presentationSources, sourceIdentifiers: sourceIdentifiers,
        onFinish: { [weak self] in self?.setFinishedFilePreview(identifier) },
        completion: { [weak self] error in
          if self?.imageViewer?.identifier == identifier { self?.imageViewer = nil }
          if let error { promise.reject(error) } else { promise.resolve(nil) }
        }
      )
      self.imageViewer = viewer
      viewer.present(urls: urls, titles: titles, selectedIndex: selectedIndex, from: presenter)
    }.runOnQueue(.main)

    // A tap can reach JS before the old viewer's close does; this tells it whether that viewer is gone.
    // A presentation main has not started yet reads as still open.
    Function("isFilePreviewFinished") { (identifier: String) -> Bool in
      self.filePreviewActivity.withLock { self.finishedFilePreview == identifier }
    }

    // A nil URL marks the item as one that could not be resolved.
    AsyncFunction("updateFile") { (identifier: String, index: Int, url: URL?) in
      if self.imageViewer?.identifier == identifier { self.imageViewer?.update(index: index, url: url) }
    }.runOnQueue(.main)

    OnDestroy {
      let presentation = self.videoPresentation
      let file = self.filePresentation
      let images = self.imageViewer
      DispatchQueue.main.async {
        presentation?.dismiss()
        file?.dismiss()
        images?.dismiss()
      }
    }

    View(T3PresentationSourceView.self) {
      ViewName("PresentationSource")
      Prop("identifier") { (view: T3PresentationSourceView, identifier: String) in
        view.sources = self.presentationSources
        view.identifier = identifier
      }
    }

    View(T3FrostedCutoutView.self) {
      ViewName("FrostedCutout")
      Prop("cutoutTop") { (view: T3FrostedCutoutView, value: Double) in view.cutoutTop = CGFloat(value) }
      Prop("cutoutWidth") { (view: T3FrostedCutoutView, value: Double) in view.cutoutWidth = CGFloat(value) }
      Prop("cutoutHeight") { (view: T3FrostedCutoutView, value: Double) in view.cutoutHeight = CGFloat(value) }
      Prop("cutoutRadius") { (view: T3FrostedCutoutView, value: Double) in view.cutoutRadius = CGFloat(value) }
      Prop("appearance") { (view: T3FrostedCutoutView, value: String) in view.appearance = value }
    }

    View(T3ContextSheetSizeView.self) {
      ViewName("ContextSheetSize")
      Prop("contentHeight") { (view: T3ContextSheetSizeView, height: Double) in
        view.contentHeight = CGFloat(height)
      }
    }

    AsyncFunction("shareFileFromSource") { (url: URL, title: String, identifier: String, promise: Promise) in
      try self.shareFile(url: url, title: title, sourceIdentifier: identifier, promise: promise)
    }.runOnQueue(.main)

    // Photos names the asset itself, so iOS ignores the Android display name.
    AsyncFunction("saveToMediaLibrary") { (url: URL, mimeType: String, name: String, promise: Promise) in
      Self.saveToMediaLibrary(url: url, mimeType: mimeType, name: name, promise: promise)
    }

    AsyncFunction("setBackgroundWork") { (busy: Bool) in
      T3BackgroundGraceSubscriber.setBusy(busy)
    }.runOnQueue(.main)

    AsyncFunction("hasInstalledWidget") { (kind: String, promise: Promise) in
      WidgetCenter.shared.getCurrentConfigurations { result in
        switch result {
        case .success(let infos):
          promise.resolve(infos.contains { $0.kind == kind || $0.kind.hasSuffix(".\(kind)") })
        case .failure:
          promise.resolve(true)
        }
      }
    }
  }

  private static func sharedItem(_ service: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrAccessGroup as String:
        Bundle.main.object(forInfoDictionaryKey: "ClankerGroup") as? String ?? "",
      kSecAttrService as String: service,
      kSecAttrSynchronizable as String: true,
    ]
  }

  /// When each device last changed its item, for every kind.
  private static func sharedItemVersions() -> [String: [String: Date]] {
    var query = sharedItem("").merging([
      kSecMatchLimit as String: kSecMatchLimitAll,
      kSecReturnAttributes as String: true,
    ]) { $1 }
    query[kSecAttrService as String] = nil
    var found: CFTypeRef?
    SecItemCopyMatching(query as CFDictionary, &found)
    return (found as? [[String: Any]] ?? []).reduce(into: [:]) {
      guard let service = $1[kSecAttrService as String] as? String,
        let account = $1[kSecAttrAccount as String] as? String
      else { return }
      $0[service, default: [:]][account] = $1[kSecAttrModificationDate as String] as? Date
    }
  }

  // UIKit presenters are main-actor isolated rather than run on the JS thread
  // the macro would otherwise pick.
  @JS
  @MainActor
  func dismissVideo(identifier: String) async {
    dismissVideoPresentation(identifier: identifier)
  }

  // expo-video activates the session for inline playback but never deactivates
  // it. Any other category or mode means another feature (recording) owns it.
  @JS
  @MainActor
  func releaseVideoAudioSession() async {
    // The fullscreen presentation releases the session in its own teardown.
    guard videoPresentation == nil else { return }
    let session = AVAudioSession.sharedInstance()
    guard session.category == .playback, session.mode == .moviePlayback else { return }
    try? session.setActive(false, options: [.notifyOthersOnDeactivation])
  }

  @JS
  @MainActor
  func dismissFile(identifier: String) async {
    dismissFilePresentation(identifier: identifier)
  }

  // Rotates the interface without Simulator menu UI scripting, which CI
  // runners cannot perform (osascript is denied Accessibility access there).
  @JS
  @MainActor
  func applyShowcaseOrientation(orientation: String) async {
    let mask: UIInterfaceOrientationMask = orientation == "landscape" ? .landscapeRight : .portrait
    for case let windowScene as UIWindowScene in UIApplication.shared.connectedScenes {
      windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { error in
        NSLog("T3NativeControls applyShowcaseOrientation(\(orientation)) failed: \(error)")
      }
      for window in windowScene.windows {
        window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
      }
    }
  }

  // Geometry requests can fail before foreground activation; callers retry until bounds match.
  // Use screen bounds because iPadOS floating-window orientation can differ from the captured framebuffer.
  @JS
  @MainActor
  func getInterfaceOrientation() async -> String {
    guard
      let windowScene = UIApplication.shared.connectedScenes
        .compactMap({ $0 as? UIWindowScene })
        .first
    else {
      return "unknown"
    }
    let bounds = windowScene.screen.coordinateSpace.bounds
    return bounds.width > bounds.height ? "landscape" : "portrait"
  }

  // Compares URLs because the dev launcher can load the app again with a new link.
  @JS
  @MainActor
  func consumeLaunchURL(url: String) async -> Bool {
    guard Self.consumedLaunchURL != url else { return false }
    Self.consumedLaunchURL = url
    return true
  }

  @JS
  @MainActor
  func isProtectedDataAvailable() async -> Bool {
    UIApplication.shared.isProtectedDataAvailable
  }

  private func launchArgument(_ flag: String) -> String? {
    let arguments = ProcessInfo.processInfo.arguments
    guard
      let flagIndex = arguments.firstIndex(of: flag),
      arguments.indices.contains(flagIndex + 1)
    else {
      return nil
    }
    return arguments[flagIndex + 1]
  }

  @JS
  func getShowcasePairingUrl() -> String? {
    launchArgument("--showcasePairingUrl")
  }

  @JS
  func getShowcaseScene() -> String? {
    let scenePath = NSHomeDirectory() + "/Library/Caches/T3ShowcaseScene"
    if let storedScene = try? String(contentsOfFile: scenePath, encoding: .utf8)
      .trimmingCharacters(in: .whitespacesAndNewlines), !storedScene.isEmpty {
      return storedScene
    }
    return launchArgument("--showcaseScene")
  }

  // The palette is fixed for the whole capture, so it only ever arrives as a
  // launch argument — unlike the scene, which the runner rewrites in place.
  @JS
  func getShowcaseTheme() -> String? {
    launchArgument("--showcaseTheme")
  }

  @JS
  func getShowcaseOrientation() -> String? {
    launchArgument("--showcaseOrientation")
  }

  @JS
  func prepareShowcaseCapture() {
    for itemClass in [kSecClassGenericPassword, kSecClassInternetPassword] {
      SecItemDelete([kSecClass as String: itemClass] as CFDictionary)
    }
  }

  @JS(.concurrent)
  func markShowcaseReady(scene: String) async {
    let readyPath = NSHomeDirectory() + "/Library/Caches/T3ShowcaseReadyScene"
    try? scene.write(toFile: readyPath, atomically: true, encoding: .utf8)
  }

  private func presentVideo(url: URL, title: String, sourceIdentifier: String, identifier: String, promise: Promise) throws {
    let isPlayableURL = url.isFileURL
      ? FileManager.default.isReadableFile(atPath: url.path)
      : (["https", "http"].contains(url.scheme?.lowercased() ?? "") && url.host != nil)
    guard videoPresentation == nil, filePresentation == nil, imageViewer == nil,
      let presenter = appContext?.utilities?.currentViewController(),
      isPlayableURL
    else {
      throw NSError(
        domain: "T3NativeVideo",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "The video preview is no longer available."]
      )
    }
    let presentation = T3NativeVideoPresentation(
      identifier: identifier, url: url, title: title,
      onPlaybackChange: { [weak self] isPlaying in
        self?.sendEvent("videoPlaybackChange", ["identifier": identifier, "isPlaying": isPlaying])
      },
      completion: { [weak self] error in
        self?.videoPresentation = nil
        if let error { promise.reject(error) } else { promise.resolve(nil) }
      }
    )
    videoPresentation = presentation
    presentation.present(from: presenter, sources: presentationSources, sourceIdentifier: sourceIdentifier)
  }

  private func dismissVideoPresentation(identifier: String) {
    if videoPresentation?.identifier == identifier { videoPresentation?.dismiss() }
  }

  private func makeFilePresentation(sourceIdentifier: String, identifier: String,
                                    promise: Promise) throws -> T3NativeFilePresentation {
    guard filePresentation == nil, videoPresentation == nil, imageViewer == nil,
      appContext?.utilities?.currentViewController() != nil
    else { throw URLError(.cannotLoadFromNetwork) }
    let file = T3NativeFilePresentation(
      identifier: identifier, sources: presentationSources, sourceIdentifier: sourceIdentifier,
      onFinish: { [weak self] in self?.setFinishedFilePreview(identifier) },
      completion: { [weak self] error in
        self?.filePresentation = nil
        if let error { promise.reject(error) } else { promise.resolve(nil) }
      }
    )
    filePresentation = file
    return file
  }

  private func setFinishedFilePreview(_ identifier: String) {
    filePreviewActivity.withLock { finishedFilePreview = identifier }
  }

  private func presentFile(_ file: T3NativeFilePresentation, url: URL, title: String, webLink: Bool) {
    guard let presenter = appContext?.utilities?.currentViewController() else { file.dismiss(); return }
    file.present(url: url, title: title, webLink: webLink, from: presenter)
  }

  private func dismissFilePresentation(identifier: String) {
    if filePresentation?.identifier == identifier { filePresentation?.dismiss() }
    if imageViewer?.identifier == identifier { imageViewer?.dismiss() }
  }

  private static func saveToMediaLibrary(url: URL, mimeType: String, name: String, promise: Promise) {
    let isVideo = mimeType.hasPrefix("video/")
    PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
      guard status == .authorized || status == .limited else {
        promise.reject(NSError(
          domain: "T3NativePhotos",
          code: 1,
          userInfo: [NSLocalizedDescriptionKey: "Allow Clanker to add photos in Settings."]
        ))
        return
      }
      PHPhotoLibrary.shared().performChanges({
        let options = PHAssetResourceCreationOptions()
        options.uniformTypeIdentifier = UTType(mimeType: mimeType)?.identifier
        options.originalFilename = name
        PHAssetCreationRequest.forAsset().addResource(
          with: isVideo ? .video : .photo, fileURL: url, options: options)
      }, completionHandler: { saved, error in
        if saved {
          promise.resolve(nil)
        } else {
          promise.reject(error ?? NSError(
            domain: "T3NativePhotos",
            code: 2,
            userInfo: [NSLocalizedDescriptionKey: isVideo ? "Photos could not save this video." : "Photos could not save this image."]
          ))
        }
      })
    }
  }

  private func shareFile(url: URL, title: String, sourceIdentifier: String, promise: Promise) throws {
    guard let presenter = appContext?.utilities?.currentViewController() else {
      throw NSError(
        domain: "T3NativePresentation",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "The presenting screen is no longer open."]
      )
    }
    try presentFileShare(
      url: url,
      title: title,
      source: presentationSources.view(for: sourceIdentifier),
      presenter: presenter,
      promise: promise
    )
  }
}
