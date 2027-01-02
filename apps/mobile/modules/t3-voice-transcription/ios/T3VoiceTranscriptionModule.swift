import AVFoundation
import AudioToolbox
import ExpoModulesCore
import Foundation

public class T3VoiceTranscriptionModule: Module {
  private let lock = NSLock()
  private weak var capture: LiveVoiceCapture?

  public func definition() -> ModuleDefinition {
    Name("T3VoiceTranscription")
    Events("audio", "transcript")

    Class(LiveVoiceRecorder.self) {
      Constructor { (destination: LiveVoiceDestination) -> LiveVoiceRecorder in
        LiveVoiceRecorder(
          destination: destination,
          onPrepare: { capture in self.lock.withLock { self.capture = capture } },
          onAudio: { uri, pcm, isLast in
            self.sendEvent("audio", ["uri": uri, "pcm": pcm, "isLast": isLast])
          })
      }
      Property("uri") { (recorder: LiveVoiceRecorder) in recorder.uri }
      AsyncFunction("prepareToRecordAsync") { (recorder: LiveVoiceRecorder) in
        guard let caches = self.appContext?.config.cacheDirectory else { throw Exceptions.AppContextLost() }
        try recorder.prepare(in: caches)
      }
      Function("record") { (recorder: LiveVoiceRecorder) in try recorder.record() }
      AsyncFunction("stop") { (recorder: LiveVoiceRecorder) in recorder.stop() }
      Function("getStatus") { (recorder: LiveVoiceRecorder) in recorder.status() }
      Function("getAvailableInputs") { (_: LiveVoiceRecorder) in
        AVAudioSession.sharedInstance().availableInputs?.map { input in
          ["name": input.portName, "type": input.portType.rawValue, "uid": input.uid]
        } ?? []
      }
      Function("setInput") { (_: LiveVoiceRecorder, uid: String) in
        let session = AVAudioSession.sharedInstance()
        guard let input = session.availableInputs?.first(where: { $0.uid == uid }) else { return }
        try session.setPreferredInput(input)
      }
    }

    Function("isAppleSpeechAvailable") {
      if #available(iOS 26, *) { return AppleSpeechEngine.isAvailable }
      return false
    }

    AsyncFunction("prepareAppleSpeech") { (locale: String) async throws -> String? in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      do {
        return try await AppleSpeechEngine.prepare(locale)
      } catch AppleSpeechEngine.Failure.unsupportedLocale {
        return nil
      }
    }

    AsyncFunction("transcribeWithAppleSpeech") { (uri: URL, locale: String) async throws -> String in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      return try await AppleSpeechEngine.transcribe(locale, file: uri)
    }

    AsyncFunction("transcribeLiveWithAppleSpeech") { (uri: String, locale: String) async throws -> String? in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      guard let capture = self.lock.withLock({ self.capture }), capture.url.absoluteString == uri else {
        return nil
      }
      return try await AppleSpeechEngine.transcribe(locale, live: capture.speech) { text in
        self.sendEvent("transcript", ["uri": uri, "text": text])
      }
    }

    AsyncFunction("decodeRecording") { (uri: URL) throws -> Data in
      guard uri.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
      var opened: ExtAudioFileRef?
      try check(ExtAudioFileOpenURL(uri as CFURL, &opened))
      guard let file = opened else { throw CocoaError(.fileReadCorruptFile) }
      defer { ExtAudioFileDispose(file) }
      var format = AudioStreamBasicDescription(
        mSampleRate: 16_000, mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
        mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2,
        mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
      let formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
      try check(ExtAudioFileSetProperty(file, kExtAudioFileProperty_ClientDataFormat, formatSize, &format))
      var pcm = Data()
      var chunk = [Int16](repeating: 0, count: 8192)
      try chunk.withUnsafeMutableBytes { bytes in
        while true {
          var frames = UInt32(bytes.count / 2)
          var buffers = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
            mNumberChannels: 1, mDataByteSize: UInt32(bytes.count), mData: bytes.baseAddress))
          try check(ExtAudioFileRead(file, &frames, &buffers))
          if frames == 0 { break }
          let count = Int(frames) * 2
          pcm.append(contentsOf: bytes.prefix(count))
        }
      }
      guard !pcm.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
      return pcm
    }
  }
}

private func check(_ status: OSStatus) throws {
  guard status == noErr else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
}
