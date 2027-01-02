import Foundation
import KokoroTTS

// The synthesis worker sends one English sentence at a time. A positive
// length is a block of 24 kHz float samples. Zero lets the worker use the
// multilingual engine for this sentence. A negative length asks it to split.
private struct Sentence: Decodable {
    let voice: String
    let text: String
    let speed: Float
}

@main
struct Reader {
    static func main() async throws {
        let folder = URL(filePath: CommandLine.arguments[1], directoryHint: .isDirectory)
        let marker = folder.appending(path: "speakandspell-coreml-ready.safetensors")
        guard FileManager.default.fileExists(atPath: marker.path) else { return }
        let model = try await KokoroTTSModel.fromPretrained(cacheDir: folder, offlineMode: true,
                                                           computeUnits: .cpuAndNeuralEngine)
        let decoder = JSONDecoder()
        let output = FileHandle.standardOutput
        while let line = readLine() {
            var samples: [Float] = []
            var count: Int32 = 0
            do {
                let sentence = try decoder.decode(Sentence.self, from: Data(line.utf8))
                samples = try autoreleasepool {
                    try model.synthesize(text: sentence.text, voice: sentence.voice, language: "en", speed: sentence.speed)
                }
                count = Int32(samples.count)
            } catch KokoroSynthesisError.phonemeLimitExceeded, KokoroSynthesisError.audioLimitExceeded {
                count = -1
            } catch {
                FileHandle.standardError.write(Data("Kokoro: \(error)\n".utf8))
            }
            try withUnsafeBytes(of: count.littleEndian) { try output.write(contentsOf: Data($0)) }
            if !samples.isEmpty {
                try samples.withUnsafeBytes { try output.write(contentsOf: Data($0)) }
            }
        }
    }
}
