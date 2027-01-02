import Foundation

final class AppleMessagesMonitor {
  private var source: AppleMessages
  private let url: URL
  private var inode: UInt64
  private var version: Int64
  private let onChange: (Result<AppleMessages, Error>) -> Void
  private var observers: [DispatchSourceFileSystemObject] = []
  private var pending: DispatchWorkItem?
  private var timer: DispatchSourceTimer?
  private let queue: DispatchQueue

  init(
    url: URL = AppleMessages.source, queue: DispatchQueue,
    onChange: @escaping (Result<AppleMessages, Error>) -> Void
  ) throws {
    self.url = url
    self.queue = queue
    self.onChange = onChange
    inode = try Self.fileNumber(url)
    source = try AppleMessages(url: url)
    version = try source.version()
    observe()
    let clock = DispatchSource.makeTimerSource(queue: queue)
    timer = clock
    clock.schedule(deadline: .now() + 15, repeating: 15, leeway: .seconds(2))
    clock.setEventHandler { [weak self] in self?.refresh() }
    clock.resume()
  }

  private static func fileNumber(_ url: URL) throws -> UInt64 {
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    guard let value = attributes[.systemFileNumber] as? NSNumber else {
      throw AppleMessages.ReadError.inaccessible
    }
    return value.uint64Value
  }

  private func refresh() {
    do {
      let current = try Self.fileNumber(url)
      if current != inode {
        source = try AppleMessages(url: url)
        inode = current
        version = -1
        observe()
      }
      let latest = try source.version()
      guard latest != version else { return }
      version = latest
      onChange(.success(source))
    } catch {
      onChange(.failure(error))
    }
  }

  // Messages rotates its WAL. Follow the directory as well as the open files.
  private func observe() {
    observers.forEach { $0.cancel() }
    observers = [url.deletingLastPathComponent().path, url.path, url.path + "-wal"].compactMap {
      path in
      let fd = open(path, O_EVTONLY | O_CLOEXEC)
      guard fd >= 0 else { return nil }
      let watch = DispatchSource.makeFileSystemObjectSource(
        fileDescriptor: fd, eventMask: [.write, .rename, .delete, .revoke], queue: queue)
      watch.setCancelHandler { close(fd) }
      watch.setEventHandler { [weak self] in
        guard let self else { return }
        if path != self.url.path && path != self.url.path + "-wal" { self.observe() }
        guard self.pending == nil else { return }
        let item = DispatchWorkItem { [weak self] in
          self?.pending = nil
          self?.refresh()
        }
        self.pending = item
        self.queue.asyncAfter(deadline: .now() + .milliseconds(200), execute: item)
      }
      watch.resume()
      return watch
    }
  }

  deinit {
    timer?.cancel()
    observers.forEach { $0.cancel() }
  }
}
