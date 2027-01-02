// Dictation on the Neural Engine of a Mac on version 27: hears speech with the Parakeet Unified that export.py lays out
// for it. The server starts one for as long as the model stays loaded (apps/server/src/speech/neural.ts).
//
//   neural-speech MODEL     answers requests until stdin closes
//
// A request is its kind, a byte, then the count of the bytes that follow, a little-endian UInt32, and those: the
// recording's next samples, mono Float32 at 16 kHz. Each is answered by a line of JSON, in turn.
//
//   b  begins a recording                         {}
//   f  hears its next samples                     {"committed": TEXT, "tentative": TEXT}
//   e  ends it and hears it again whole           {"text": TEXT}
//   t  hears a whole recording's samples          {"text": TEXT}
//
// The first line says the model is loaded, {"ready": true}, or that Core AI still has to prepare it for this Mac, which
// takes a minute once, {"ready": false}: then the program does that and ends. A failed request answers {"error": WHY}.
import Accelerate
import CoreAI
import Foundation

enum Speech {
    static let rate = 16_000, hop = 160, mels = 128
    /// Feature frames, and samples, in a frame of the encoder: 80 ms.
    static let step = 8, frame = hop * step
    static let width = 1024
    /// The windows the encoder takes, in its frames.
    static let short = 128, long = 384
    /// What live speech is heard with, as the model was trained to: what a chunk sees before and after it.
    static let left = 70, chunk = 7, right = 7
}

struct Failure: Error, CustomStringConvertible { let description: String }

/// The log-mel features NeMo's preprocessor computes: pre-emphasis, a 25 ms Hann window every 10 ms in the middle of a
/// 512-point transform, power, 128 Slaney mel bands, a logarithm, and each band normalized over the recording.
final class Features {
    private static let size = 512, taps = 400, bins = 257
    private let transform = vDSP.FFT(log2n: 9, radix: .radix2, ofType: DSPSplitComplex.self)!
    private let window: [Float], bands: [Float]

    init() {
        window = (0..<Self.taps).map { Float(0.5 - 0.5 * cos(2 * .pi * Double($0) / Double(Self.taps - 1))) }
        // Slaney's scale: linear to 1 kHz, logarithmic above.
        let step = log(6.4) / 27, linear = 200.0 / 3
        func mel(_ hz: Double) -> Double { hz < 1000 ? hz / linear : 1000 / linear + log(hz / 1000) / step }
        func hz(_ mel: Double) -> Double { mel < 1000 / linear ? mel * linear : 1000 * exp(step * (mel - 1000 / linear)) }
        let edges = (0..<Speech.mels + 2).map { hz(mel(Double(Speech.rate) / 2) * Double($0) / Double(Speech.mels + 1)) }
        bands = (0..<Speech.mels).flatMap { band in
            (0..<Self.bins).map { bin in
                let at = Double(bin * Speech.rate) / Double(Self.size)
                let rising = (at - edges[band]) / (edges[band + 1] - edges[band]), falling = (edges[band + 2] - at) / (edges[band + 2] - edges[band + 1])
                return Float(max(0, min(rising, falling)) * 2 / (edges[band + 2] - edges[band]))
            }
        }
    }

    /// A row of 128 for each 10 ms.
    func compute(_ samples: ArraySlice<Float>) -> [Float] {
        let rows = samples.count / Speech.hop
        guard rows > 0 else { return [] }
        // Half a transform of nothing on either side.
        var sound = [Float](repeating: 0, count: samples.count + Self.size)
        var last: Float = 0
        for (at, sample) in samples.enumerated() {
            sound[at + Self.size / 2] = sample - 0.97 * last
            last = sample
        }
        var power = [Float](repeating: 0, count: rows * Self.bins)
        var real = [Float](repeating: 0, count: Self.size / 2), imaginary = real, windowed = [Float](repeating: 0, count: Self.size)
        for row in 0..<rows {
            let from = row * Speech.hop + (Self.size - Self.taps) / 2
            vDSP.multiply(sound[from..<from + Self.taps], window, result: &windowed[(Self.size - Self.taps) / 2..<(Self.size + Self.taps) / 2])
            real.withUnsafeMutableBufferPointer { real in
                imaginary.withUnsafeMutableBufferPointer { imaginary in
                    var split = DSPSplitComplex(realp: real.baseAddress!, imagp: imaginary.baseAddress!)
                    windowed.withUnsafeBytes { vDSP_ctoz($0.bindMemory(to: DSPComplex.self).baseAddress!, 2, &split, 1, vDSP_Length(Self.size / 2)) }
                    transform.forward(input: split, output: &split)
                    // The transform is twice the usual one, and holds the last bin in the first's place.
                    let out = row * Self.bins
                    power[out] = split.realp[0] * split.realp[0] / 4
                    power[out + Self.bins - 1] = split.imagp[0] * split.imagp[0] / 4
                    for bin in 1..<Self.size / 2 { power[out + bin] = (split.realp[bin] * split.realp[bin] + split.imagp[bin] * split.imagp[bin]) / 4 }
                }
            }
        }
        var out = [Float](repeating: 0, count: rows * Speech.mels)
        let (mels, bins) = (Speech.mels, Self.bins)
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, rows, mels, bins, 1, power, bins, bands, bins, 0, &out, mels)
        vDSP.add(Float(sign: .plus, exponent: -24, significand: 1), out, result: &out)
        vForce.log(out, result: &out)
        for band in 0..<Speech.mels {
            out.withUnsafeMutableBufferPointer { out in
                let column = out.baseAddress! + band, stride = vDSP_Stride(Speech.mels), count = vDSP_Length(rows)
                var mean: Float = 0, variance: Float = 0
                vDSP_meanv(column, stride, &mean, count)
                var less = -mean
                vDSP_vsadd(column, stride, &less, column, stride, count)
                vDSP_svesq(column, stride, &variance, count)
                var scale = 1 / ((variance / Float(max(rows - 1, 1))).squareRoot() + 1e-5)
                vDSP_vsmul(column, stride, &scale, column, stride, count)
            }
        }
        return out
    }
}

/// The encoder, on the Neural Engine.
final class Encoder: Sendable {
    private let functions: [Int: InferenceFunction]

    init(_ model: AIModel) throws {
        var functions: [Int: InferenceFunction] = [:]
        for window in [Speech.short, Speech.long] { functions[window] = try model.loadFunction(named: "hear\(window)") }
        guard functions.count == 2 else { throw Failure(description: "the model is another's") }
        self.functions = functions
    }

    /// A row of 1,024 for each 80 ms of the features' frames. `live` keeps each chunk from what live speech has yet to say.
    func run(_ features: [Float], live: Bool) async throws -> [Float] {
        let rows = features.count / Speech.mels, frames = (rows + Speech.step - 1) / Speech.step
        let window = frames <= Speech.short ? Speech.short : Speech.long, function = functions[window]!
        let given: [(String, (UnsafeMutablePointer<Float16>, Int) -> Void)] = [
            // Each beyond the recording is nothing.
            ("features", { row, at in
                if at < rows { for band in 0..<Speech.mels { row[band] = Float16(features[at * Speech.mels + band]) } } else { row.update(repeating: 0, count: Speech.mels) }
            }),
            ("past", { row, at in row[0] = at >= (rows + 1) / 2 * 2 ? 2000 : 0 }),
            ("heard", { row, _ in for at in 0..<window { row[at] = at < frames ? 1 : 0 } }),
            ("sees", { row, key in
                for query in 0..<window {
                    let start = query / Speech.chunk * Speech.chunk
                    let sees = key < frames && (!live || key >= start - Speech.left && key < start + Speech.chunk + Speech.right)
                    row[query] = sees ? 0 : -2000
                }
            }),
        ]
        var inputs: [String: NDArray] = [:]
        for (name, fill) in given {
            guard case let .ndArray(descriptor)? = function.descriptor.inputDescriptor(of: name) else { throw Failure(description: "the model takes no \(name)") }
            var array = NDArray(descriptor: descriptor)
            // Every input is rows of one plane, whatever the dimensions between them.
            array.mutableView(as: Float16.self).withUnsafeMutablePointer { to, shape, strides in
                let outer = (0..<shape.count - 1).first { shape[$0] > 1 } ?? 0
                for at in 0..<shape[outer] { fill(to + at * strides[outer], at) }
            }
            inputs[name] = array
        }
        var found = try await function.run(inputs: inputs)
        guard let answer = found.remove("frames")?.ndArray else { throw Failure(description: "the model answered nothing") }
        var out = [Float](repeating: 0, count: frames * Speech.width)
        answer.view(as: Float16.self).withUnsafePointer { from, shape, strides in
            for channel in 0..<Speech.width {
                for at in 0..<frames { out[at * Speech.width + channel] = Float((from + channel * strides[1])[at * strides[shape.count - 1]]) }
            }
        }
        return out
    }
}

/// The networks that write the tokens: a prediction of the next from those so far, and the joint network that scores it
/// against a frame of the encoder.
final class Decoder {
    private static let width = 640, tokens = 1025, blank = 1024
    /// The most tokens a frame writes.
    private static let most = 10

    private struct Map {
        let weights: [Float], offsets: [Float], inputs: Int

        func add(_ x: [Float], to out: inout [Float]) {
            cblas_sgemv(CblasRowMajor, CblasNoTrans, weights.count / inputs, inputs, 1, weights, inputs, x, 1, 1, &out, 1)
        }
        func run(_ x: [Float]) -> [Float] {
            var out = offsets
            add(x, to: &out)
            return out
        }
    }

    /// What was written so far, as the next token depends on it.
    struct State {
        fileprivate var kept = [[Float]](repeating: [Float](repeating: 0, count: width), count: 2)
        fileprivate var cells = [[Float]](repeating: [Float](repeating: 0, count: width), count: 2)
        fileprivate var written: [Float] = []
    }

    private let table: [Float], layers: [(input: Map, kept: Map)], heard: Map, written: Map, scores: Map
    private let pieces: [String]

    init(_ folder: URL) throws {
        let data = try Data(contentsOf: folder.appending(path: "decoder.f16"))
        var values = [Float](repeating: 0, count: data.count / 2), at = 0
        data.withUnsafeBytes { half in vDSP.convertElements(of: half.bindMemory(to: Float16.self), to: &values) }
        func take(_ count: Int) -> [Float] { defer { at += count }; return Array(values[at..<at + count]) }
        let width = Self.width
        table = take(Self.tokens * width)
        layers = (0..<2).map { _ in
            let input = take(4 * width * width), kept = take(4 * width * width)
            return (Map(weights: input, offsets: take(4 * width), inputs: width), Map(weights: kept, offsets: [], inputs: width))
        }
        heard = Map(weights: take(width * Speech.width), offsets: take(width), inputs: Speech.width)
        written = Map(weights: take(width * width), offsets: take(width), inputs: width)
        scores = Map(weights: take(Self.tokens * width), offsets: take(Self.tokens), inputs: width)
        pieces = try String(contentsOf: folder.appending(path: "tokens.txt"), encoding: .utf8).split(separator: "\n").map(String.init)
        guard at == values.count, pieces.count == Self.blank else { throw Failure(description: "the decoder is another model's") }
    }

    /// Before anything is written, what came before is nothing.
    func start() -> State {
        var state = State()
        write([Float](repeating: 0, count: Self.width), into: &state)
        return state
    }

    private func write(_ token: [Float], into state: inout State) {
        var x = token
        let width = Self.width
        for (at, layer) in layers.enumerated() {
            var gates = layer.input.run(x)
            layer.kept.add(state.kept[at], to: &gates)
            // What is let in, what is forgotten, what is new, and what is let out.
            for unit in 0..<width {
                func gate(_ value: Float) -> Float { 1 / (1 + exp(-value)) }
                let cell = gate(gates[width + unit]) * state.cells[at][unit] + gate(gates[unit]) * tanh(gates[2 * width + unit])
                state.cells[at][unit] = cell
                state.kept[at][unit] = gate(gates[3 * width + unit]) * tanh(cell)
            }
            x = state.kept[at]
        }
        state.written = written.run(x)
    }

    /// The tokens the frames say, a row of 1,024 each, with the frame each is written at.
    func read(_ frames: ArraySlice<Float>, _ state: inout State) -> [(token: Int, frame: Int)] {
        var said: [(token: Int, frame: Int)] = []
        for at in 0..<frames.count / Speech.width {
            let from = frames.startIndex + at * Speech.width, frame = heard.run(Array(frames[from..<from + Speech.width]))
            for _ in 0..<Self.most {
                let likely = scores.run(vDSP.threshold(vDSP.add(frame, state.written), to: 0, with: .zeroFill))
                let token = Int(vDSP.indexOfMaximum(likely).0)
                if token == Self.blank { break }
                said.append((token, at))
                write(Array(table[token * Self.width..<(token + 1) * Self.width]), into: &state)
            }
        }
        return said
    }

    func text(_ tokens: [Int]) -> String {
        tokens.map { pieces[$0] }.joined().replacing("▁", with: " ")
    }
}

/// Hears one recording at a time.
actor Listener {
    private let encoder: Encoder, decoder: Decoder, features = Features()
    private var samples: [Float] = []
    /// The recording's frames that are written for good, their tokens and what comes after them.
    private var settled = 0
    private var tokens: [Int] = []
    private var state: Decoder.State
    /// The samples heard when the newest words were last written, and those words.
    private var last = 0
    private var newest: [Int] = []
    /// Live speech is heard again after this many samples more, 160 ms.
    private static let pace = 2 * Speech.frame
    /// The newest frames, whose words may be half said.
    private static let unsure = 2

    init(_ model: AIModel, _ folder: URL) throws {
        encoder = try Encoder(model)
        decoder = try Decoder(folder)
        state = decoder.start()
    }

    func begin() {
        samples = []
        (settled, last, tokens, newest) = (0, 0, [], [])
        state = decoder.start()
    }

    /// Writes what the samples add: for good up to where all that a chunk sees is heard, and the rest as it is known.
    func hear(_ more: [Float]) async throws -> (committed: String, tentative: String) {
        samples += more
        while samples.count - last >= Self.pace {
            // A recording that comes in at once is heard as if it had come in time.
            let end = min(samples.count, (settled + Speech.chunk + Speech.right) * Speech.frame) / Speech.frame, start = max(0, settled - Speech.left)
            let whole = end - settled == Speech.chunk + Speech.right
            let frames = try await encoder.run(features.compute(samples[start * Speech.frame..<end * Speech.frame]), live: true)
            last = whole ? end * Speech.frame : samples.count
            let from = (settled - start) * Speech.width
            if whole {
                tokens += decoder.read(frames[from..<from + Speech.chunk * Speech.width], &state).map(\.token)
                settled += Speech.chunk
            }
            var ahead = state
            let rest = from + (whole ? Speech.chunk * Speech.width : 0), sure = frames.count - Self.unsure * Speech.width
            newest = rest < sure ? decoder.read(frames[rest..<sure], &ahead).map(\.token) : []
        }
        let committed = decoder.text(tokens)
        return (String(committed.drop { $0 == " " }), committed.isEmpty ? String(decoder.text(newest).drop { $0 == " " }) : decoder.text(newest))
    }

    /// The recording's text: live hearing marks where sentences end more often than hearing it whole, which gets more of the
    /// words right.
    func finish() async throws -> String {
        defer { begin() }
        return Self.join(live: decoder.text(tokens + newest), whole: try await transcribe(samples))
    }

    /// The words of the recording heard whole, written as they were live where both heard the same.
    private static func join(live: String, whole: String) -> String {
        let live = live.split(separator: " ").map(String.init), whole = whole.split(separator: " ").map(String.init)
        let short = ["mister": "mr", "missus": "mrs", "doctor": "dr"]
        func sound(_ word: String) -> String {
            let letters = word.lowercased().filter { $0.isLetter || $0.isNumber }
            return short[letters] ?? letters
        }
        func mark(_ word: String?) -> Character? { word?.last.flatMap { ".?!,".contains($0) ? $0 : nil } }
        var onlyLive = Set<Int>(), onlyWhole = Set<Int>()
        for change in whole.map(sound).difference(from: live.map(sound)) {
            switch change {
            case let .remove(at, _, _): onlyLive.insert(at)
            case let .insert(at, _, _): onlyWhole.insert(at)
            }
        }
        var out: [String] = [], (a, b) = (0, 0)
        while a < live.count || b < whole.count {
            let fromLive = live[a...].indices.prefix { onlyLive.contains($0) }.map { live[$0] }
            let fromWhole = whole[b...].indices.prefix { onlyWhole.contains($0) }.map { whole[$0] }
            (a, b) = (a + fromLive.count, b + fromWhole.count)
            // Three words more are a passage that hearing it whole left out.
            if fromLive.count >= fromWhole.count + 3 {
                out += fromLive
            } else if let last = fromWhole.last {
                out += fromWhole
                if mark(last) == nil, let mark = mark(fromLive.last) { out[out.count - 1].append(mark) }
            }
            guard a < live.count, b < whole.count else { continue }
            var word = live[a]
            if mark(word) == nil, let mark = mark(whole[b]), mark == "," || a + 1 == live.count || live[a + 1].first!.isUppercase { word.append(mark) }
            out.append(word)
            (a, b) = (a + 1, b + 1)
        }
        return out.joined(separator: " ")
    }

    /// Hears a recording whole, or in stretches cut at pauses: each word with all that was said around it.
    func transcribe(_ samples: [Float]) async throws -> String {
        var texts: [String] = [], rest = samples[...]
        while rest.count >= Speech.frame {
            let stretch = rest.prefix(Self.stretch(rest))
            let frames = try await encoder.run(features.compute(stretch), live: false)
            var state = decoder.start()
            let said = decoder.read(frames[...], &state), lost = Self.lost(said.map(\.frame), in: stretch)
            let text = decoder.text(said.prefix { $0.frame < lost ?? .max }.map(\.token)).trimmingCharacters(in: .whitespaces)
            if !text.isEmpty { texts.append(text) }
            rest = rest.dropFirst(lost.map { $0 * Speech.frame } ?? stretch.count)
        }
        return texts.joined(separator: " ")
    }

    /// The model can write nothing after a sentence, whatever is said, and hears that when it starts there: the frame after
    /// a token that 2 s without another follow, a second of them about as loud as the speech.
    private static func lost(_ written: [Int], in stretch: ArraySlice<Float>) -> Int? {
        let count = stretch.count / Speech.frame
        let loud = (0..<count).map { vDSP.meanSquare(stretch[stretch.startIndex + $0 * Speech.frame..<stretch.startIndex + ($0 + 1) * Speech.frame]) }
        let speech = loud.sorted()[count * 9 / 10] / 100
        return zip(written, written.dropFirst() + [count]).first { last, next in
            next - last > 25 && loud[last + 1..<next].count { $0 > speech } > 12
        }.map { $0.0 + 1 }
    }

    /// How much of the recording is heard at once: all that fits the window, or up to the last pause after 5 s that is as
    /// good as the quietest.
    private static func stretch(_ samples: ArraySlice<Float>) -> Int {
        let most = Speech.long * Speech.frame
        guard samples.count > most else { return samples.count }
        // Loudness by the 20 ms, and a pause of 300 ms, as good as the quietest within 6 dB of it.
        let hop = Speech.rate / 50, wide = 15, first = 5 * Speech.rate / hop
        let loud = (first..<most / hop).map { vDSP.sumOfSquares(samples[samples.startIndex + $0 * hop..<samples.startIndex + ($0 + 1) * hop]) }
        let pauses = (0...loud.count - wide).map { vDSP.sum(loud[$0..<$0 + wide]) }
        let quietest = max(vDSP.minimum(pauses), 1e-9)
        return (first + pauses.lastIndex { $0 <= quietest * 4 }! + wide / 2) * hop
    }
}

@main struct NeuralSpeech {
    static func say(_ answer: [String: Any]) {
        FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: answer) + Data("\n".utf8))
    }

    static func main() async {
        do {
            guard CommandLine.arguments.count == 2 else { throw Failure(description: "usage: neural-speech MODEL") }
            guard ComputeUnitKind.availableKinds.contains(.neuralEngine) else { throw Failure(description: "this Mac has no Neural Engine") }
            let folder = URL(filePath: CommandLine.arguments[1]), url = folder.appending(path: "encoder.aimodel")
            let options = SpecializationOptions(preferredComputeUnitKind: .neuralEngine), cache = AIModelCache.default
            guard let model = try cache.model(for: url, options: options) else { return try await prepare(url, options, cache) }
            let listener: Listener
            do {
                listener = try Listener(model, folder)
                // The system can drop what the Neural Engine runs and keep the rest: that shows when it runs.
                _ = try await listener.transcribe([Float](repeating: 0, count: Speech.rate))
            } catch {
                try? cache.deleteEntry(for: url, options: options)
                return try await prepare(url, options, cache)
            }
            say(["ready": true])
            while let (kind, samples) = request() {
                do {
                    switch kind {
                    case UInt8(ascii: "b"):
                        await listener.begin()
                        say([:])
                    case UInt8(ascii: "f"):
                        let text = try await listener.hear(samples)
                        say(["committed": text.committed, "tentative": text.tentative])
                    case UInt8(ascii: "e"): say(["text": try await listener.finish()])
                    case UInt8(ascii: "t"): say(["text": try await listener.transcribe(samples)])
                    default: throw Failure(description: "no request of that kind")
                    }
                } catch { say(["error": String(describing: error)]) }
            }
        } catch {
            say(["error": String(describing: error)])
            exit(1)
        }
    }

    private static func prepare(_ url: URL, _ options: SpecializationOptions, _ cache: AIModelCache) async throws {
        say(["ready": false])
        let model = try await AIModel.specialize(contentsOf: url, options: options, cache: cache)
        _ = try await Listener(model, url.deletingLastPathComponent()).transcribe([Float](repeating: 0, count: Speech.rate))
    }

    private static func request() -> (UInt8, [Float])? {
        guard let head = read(5) else { return nil }
        let count = head.dropFirst().enumerated().reduce(0) { $0 | Int($1.element) << (8 * $1.offset) }
        guard let bytes = count == 0 ? Data() : read(count) else { return nil }
        return (head[0], bytes.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) })
    }

    private static func read(_ count: Int) -> Data? {
        var data = Data()
        while data.count < count {
            guard let more = try? FileHandle.standardInput.read(upToCount: count - data.count), !more.isEmpty else { return nil }
            data += more
        }
        return data
    }
}
