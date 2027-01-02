import AVFoundation
import ExpoModulesCore
import UIKit

enum LiveVoiceDestination: String, Enumerable {
  case local
  case environment
}

/// One recording as 16 kHz mono PCM: a WAV file, plus the same audio as it arrives.
final class LiveVoiceCapture: @unchecked Sendable {
  private static let format = AVAudioFormat(
    commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!

  let url: URL
  /// Audio for on-device speech, held until the model is ready to read it.
  let speech: AsyncStream<AVAudioPCMBuffer>
  private let speechInput: AsyncStream<AVAudioPCMBuffer>.Continuation
  private let destination: LiveVoiceDestination
  private let onAudio: (_ pcm: Data, _ isLast: Bool) -> Void
  private let lock = NSLock()
  private var file: AVAudioFile?
  private var converter: AVAudioConverter?
  private var frames: AVAudioFramePosition = 0
  private var level: Float = -160

  init(
    directory: URL, destination: LiveVoiceDestination,
    onAudio: @escaping (_ pcm: Data, _ isLast: Bool) -> Void
  ) throws {
    url = directory.appendingPathComponent("dictation-\(UUID().uuidString).wav")
    self.destination = destination
    self.onAudio = onAudio
    (speech, speechInput) = AsyncStream.makeStream(of: AVAudioPCMBuffer.self)
    file = try AVAudioFile(
      forWriting: url, settings: Self.format.settings,
      commonFormat: Self.format.commonFormat, interleaved: true)
  }

  var status: (milliseconds: Int, level: Float) {
    lock.withLock { (Int(frames * 1000 / 16_000), level) }
  }

  func append(_ input: AVAudioPCMBuffer) throws {
    try lock.withLock {
      guard file != nil else { return }
      // A different microphone can bring a different format.
      if converter?.inputFormat != input.format {
        try convert(nil)
        converter = AVAudioConverter(from: input.format, to: Self.format)
        converter?.downmix = true
      }
      try convert(input)
    }
  }

  func finish() {
    lock.withLock {
      guard file != nil else { return }
      try? convert(nil)
      file?.close()
      file = nil
      speechInput.finish()
      if destination == .environment { onAudio(Data(), true) }
    }
  }

  /// Nil drains what the converter still holds.
  private func convert(_ input: AVAudioPCMBuffer?) throws {
    guard let converter else { return }
    let ratio = Self.format.sampleRate / converter.inputFormat.sampleRate
    let capacity = AVAudioFrameCount(Double(input?.frameLength ?? 0) * ratio) + 1024
    guard let output = AVAudioPCMBuffer(pcmFormat: Self.format, frameCapacity: capacity) else { return }
    var pending = input
    var failure: NSError?
    converter.convert(to: output, error: &failure) { _, status in
      guard let next = pending else {
        status.pointee = input == nil ? .endOfStream : .noDataNow
        return nil
      }
      pending = nil
      status.pointee = .haveData
      return next
    }
    if let failure { throw failure }
    let count = Int(output.frameLength)
    guard count > 0, let samples = output.int16ChannelData?[0] else { return }
    try file?.write(from: output)
    frames += AVAudioFramePosition(count)
    var energy: Float = 0
    for index in 0..<count {
      let sample = Float(samples[index]) / 32_768
      energy += sample * sample
    }
    level = max(-160, 10 * log10(max(energy / Float(count), 1e-16)))
    switch destination {
    case .local: speechInput.yield(output)
    case .environment: onAudio(Data(bytes: samples, count: count * 2), false)
    }
  }
}

/// Stands in for expo-audio's recorder, whose file cannot be read until recording stops.
final class LiveVoiceRecorder: SharedObject, @unchecked Sendable {
  private let destination: LiveVoiceDestination
  private let onPrepare: (LiveVoiceCapture) -> Void
  private let onAudio: (_ uri: String, _ pcm: Data, _ isLast: Bool) -> Void
  // Route, interruption and lifecycle notifications arrive on other threads.
  private let control = DispatchQueue(label: "t3.live-voice-recorder")
  private var capture: LiveVoiceCapture?
  private var engine: AVAudioEngine?
  private var observers: [NSObjectProtocol] = []
  private var isPaused = false

  init(
    destination: LiveVoiceDestination,
    onPrepare: @escaping (LiveVoiceCapture) -> Void,
    onAudio: @escaping (_ uri: String, _ pcm: Data, _ isLast: Bool) -> Void
  ) {
    self.destination = destination
    self.onPrepare = onPrepare
    self.onAudio = onAudio
    super.init()
  }

  var uri: String? { control.sync { capture?.url.absoluteString } }

  func prepare(in directory: URL) throws {
    try control.sync {
      end()
      let onAudio = self.onAudio
      var uri = ""
      let next = try LiveVoiceCapture(directory: directory, destination: destination) { pcm, isLast in
        onAudio(uri, pcm, isLast)
      }
      uri = next.url.absoluteString
      capture = next
      onPrepare(next)
    }
  }

  func record() throws {
    try control.sync {
      guard capture != nil, engine == nil else { throw CocoaError(.featureUnsupported) }
      try startEngine()
      observe()
    }
  }

  func stop() {
    control.sync { end() }
  }

  func status() -> [String: Any] {
    control.sync {
      let status = capture?.status
      return [
        "canRecord": capture != nil,
        "isRecording": engine != nil && !isPaused,
        "durationMillis": status?.milliseconds ?? 0,
        "metering": status?.level ?? -160,
        "mediaServicesDidReset": false,
        "url": capture?.url.absoluteString as Any,
      ]
    }
  }

  override func sharedObjectWillRelease() {
    stop()
  }

  private func startEngine() throws {
    // A new engine reads the current microphone's format; a reused one can keep the last route's.
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let hardware = input.outputFormat(forBus: 0)
    guard hardware.sampleRate > 0, hardware.channelCount > 0 else { throw CocoaError(.featureUnsupported) }
    let capture = self.capture
    input.installTap(
      onBus: 0, bufferSize: AVAudioFrameCount(hardware.sampleRate / 10), format: nil
    ) { [weak self] buffer, _ in
      do {
        try capture?.append(buffer)
      } catch {
        self?.fail(engine)
      }
    }
    engine.prepare()
    do {
      try engine.start()
    } catch {
      input.removeTap(onBus: 0)
      throw error
    }
    self.engine = engine
  }

  private func stopEngine() {
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
  }

  private func end() {
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    stopEngine()
    isPaused = false
    capture?.finish()
  }

  private func fail(_ failed: AVAudioEngine? = nil) {
    control.async { [weak self] in
      guard let self, let engine = self.engine, failed == nil || failed === engine else { return }
      self.finishEarly(hasError: true)
    }
  }

  /// The system ended the recording; the app finishes with the audio captured so far.
  private func finishEarly(hasError: Bool) {
    end()
    emit(event: "recordingStatusUpdate", payload: [
      "isFinished": true,
      "hasError": hasError,
      "error": nil,
      "url": capture?.url.absoluteString,
    ])
  }

  private func observe() {
    on(.AVAudioEngineConfigurationChange) { recorder, notification in
      // The engine stops itself when the microphone changes. Continue the same recording on the new one.
      guard notification.object as? AVAudioEngine === recorder.engine, !recorder.isPaused else { return }
      recorder.stopEngine()
      do { try recorder.startEngine() } catch { recorder.finishEarly(hasError: true) }
    }
    on(AVAudioSession.interruptionNotification) { recorder, notification in
      let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
      if type == AVAudioSession.InterruptionType.began.rawValue { recorder.finishEarly(hasError: false) }
    }
    on(AVAudioSession.mediaServicesWereResetNotification) { recorder, _ in
      recorder.finishEarly(hasError: true)
    }
    on(UIApplication.didEnterBackgroundNotification) { recorder, _ in
      recorder.stopEngine()
      recorder.isPaused = true
    }
    on(UIApplication.willEnterForegroundNotification) { recorder, _ in
      guard recorder.isPaused else { return }
      recorder.isPaused = false
      do { try recorder.startEngine() } catch { recorder.finishEarly(hasError: true) }
    }
  }

  private func on(
    _ name: Notification.Name, _ handle: @escaping (LiveVoiceRecorder, Notification) -> Void
  ) {
    observers.append(
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] notification in
        // An engine must not be torn down on the thread that delivers its own notification.
        self?.control.async { [weak self] in
          guard let self, !self.observers.isEmpty else { return }
          handle(self, notification)
        }
      })
  }
}
