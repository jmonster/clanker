const { createRequire, findPackageJSON } = await import("node:module");
const { readFileSync } = await import("node:fs");
const { dirname, join } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const packageJson = (name) => {
  const path = findPackageJSON(name, baseUrl);
  if (!path) throw new Error("The " + name + " package is unavailable.");
  return path;
};
let model;
let openModel;
let reader;
const startReader = async () => {
  const program = process.env.T3CODE_KOKORO_READER;
  if (!program) return;
  const { existsSync } = await import("node:fs");
  const { homedir } = await import("node:os");
  const folder = join(
    homedir(),
    "Library",
    "Caches",
    "speak-and-spell-models",
    "kokoro-sentence-v1",
  );
  if (!existsSync(program) || !existsSync(join(folder, "speakandspell-coreml-ready.safetensors")))
    return;
  const { spawn } = await import("node:child_process");
  const child = spawn(program, [folder], { stdio: ["pipe", "pipe", "inherit"] });
  // A worker can disappear during a write. Its output ends in either case.
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  const output = child.stdout[Symbol.asyncIterator]();
  let tail = Buffer.alloc(0);
  const read = async (length) => {
    const bytes = Buffer.alloc(length);
    for (let offset = 0; offset < length;) {
      if (!tail.length) {
        const next = await output.next();
        if (next.done) throw new Error("Kokoro reader exited.");
        tail = next.value;
      }
      const copied = tail.copy(bytes, offset);
      offset += copied;
      tail = tail.subarray(copied);
    }
    return bytes;
  };
  const speak = async (text, voice, speed) => {
    try {
      child.stdin.write(JSON.stringify({ text, voice, speed }) + "\n");
      const count = (await read(4)).readInt32LE();
      if (count < 0) return "split";
      if (count > 24_000 * 30) throw new Error("Invalid Kokoro sample count.");
      if (count) {
        const pcm = await read(count * 4);
        return new Float32Array(pcm.buffer, pcm.byteOffset, count);
      }
    } catch (error) {
      child.kill();
      reader = undefined;
      console.warn("Falling back to multilingual speech:", error);
    }
  };
  // Core ML can spend seconds compiling on a new Mac. Until the first
  // answer arrives, use audio.cpp and drain the late answer exactly once.
  let warming = false;
  let ready = false;
  return async (text, voice, speed) => {
    if (warming) return;
    if (ready) return speak(text, voice, speed);
    warming = true;
    const first = speak(text, voice, speed).finally(() => {
      ready = true;
      warming = false;
    });
    let timer;
    try {
      return await Promise.race([
        first,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 1000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
};
let aligner;
let lame;
const loadKoffi = () => {
  const koffiPath = packageJson("koffi");
  return createRequire(koffiPath)(dirname(koffiPath));
};
let cancelled = false;
const reply = (message) => process.send({ type: "t3-synthesis-reply", ...message });
// lamejs returns Int8Array, which the parent would not recognize as audio bytes.
const chunk = (bytes) => {
  if (bytes.length)
    process.send({
      type: "t3-synthesis-chunk",
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length),
    });
};
process.on("message", async (message) => {
  if (message.kind === "cancel") {
    cancelled = true;
    return;
  }
  try {
    if (message.kind === "loadAligner") {
      aligner = bindAudioCpp(loadKoffi(), message.libraryPath).loadAligner(message.modelPath, {
        backend: message.backend,
        threads: message.threads,
      });
      reply({ ok: true, backend: aligner.backend });
    } else if (message.kind === "align") {
      reply({ ok: true, words: aligner.align(message.request) });
    } else if (message.kind === "load") {
      const lamePath = packageJson("@breezystack/lamejs");
      const lameEntry = join(dirname(lamePath), JSON.parse(readFileSync(lamePath, "utf8")).module);
      lame = await import(pathToFileURL(lameEntry).href);
      openModel = async (backend = message.backend) => {
        const { Worker } = await import("node:worker_threads");
        const thread = new Worker(inference, {
          eval: true,
          workerData: { ...message, backend, koffiPath: packageJson("koffi") },
        });
        let pending = Promise.withResolvers();
        let failure;
        const fail = (error) => {
          failure = error;
          pending?.reject(error);
        };
        thread.on("error", fail);
        thread.on("exit", () => fail(new Error("Speech inference stopped.")));
        thread.on("message", (answer) => {
          const call = pending;
          pending = undefined;
          if (answer.error) call.reject(new Error(answer.error));
          else call.resolve(answer);
        });
        const info = await pending.promise;
        return {
          ...info,
          dispose: () => thread.terminate(),
          async call(action, request) {
            if (failure) throw failure;
            pending = Promise.withResolvers();
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker thread messages have no target origin.
            thread.postMessage({ action, request });
            return (await pending.promise).audio;
          },
        };
      };
      reader = message.kokoroLanguages && (await startReader());
      if (reader) {
        reply({ ok: true, backend: "coreml", languages: message.kokoroLanguages });
      } else {
        model = await openModel();
        reply({ ok: true, backend: model.backend, languages: model.languages });
      }
    } else if (message.kind === "synthesize") {
      cancelled = false;
      // One encoder across every part keeps the MP3 a single seamless stream.
      let encoder;
      let limiter;
      let format;
      // The line each part of the audio speaks, so its words can be aligned to that text.
      let span;
      const emit = async (samples, line) => {
        const pcm = pcm16Mono(samples, format.channels);
        if (pcm.length)
          process.send({ type: "t3-synthesis-pcm", pcm, rate: format.sampleRate, span: line });
        // Emit the first few MP3 frames as soon as they are ready.
        for (let start = 0; start < pcm.length && !cancelled;) {
          const end = start + (start ? ENCODE_SLICE_SAMPLES : 3 * 1152);
          chunk(encoder.encodeBuffer(pcm.subarray(start, end)));
          start = end;
          // Lets IPC deliver the slice, and a cancel arrive, before the next one.
          await new Promise((resolve) => setImmediate(resolve));
        }
      };
      const play = async (samples, sampleRate, channels, line) => {
        // Dispatch the next native call before starting CPU encoding.
        await new Promise((resolve) => setImmediate(resolve));
        encoder ??= new lame.Mp3Encoder(1, sampleRate, mp3Kbps(sampleRate));
        format ??= { sampleRate, channels };
        limiter ??= peakLimiter(sampleRate, channels);
        await emit(limiter.limit(samples), line);
      };
      // One chunk of lookahead bounds memory and cancellation latency.
      // Drain the encoder before returning, including on a native error.
      let encoding;
      const queue = async (samples, rate, channels) => {
        await encoding;
        if (cancelled) return;
        encoding = play(samples, rate, channels, span);
        encoding.catch(() => {}); // observed by the next queue or the drain
      };
      const { lines, ...options } = message.request;
      const pending = lines.map(({ text, start, end }) => ({ text, span: { start, end } }));
      try {
        while (pending.length && !cancelled) {
          const { text, span: line, retried } = pending.shift();
          span = line;
          let spoke = false;
          let streaming = false;
          try {
            const voice = options.options?.voice_id;
            if (
              reader &&
              (!options.language || options.language === "en") &&
              /^[ab][fm]_/.test(voice)
            ) {
              const audio = await reader(text, voice, Number(options.options?.speed ?? 1));
              if (cancelled) break;
              if (audio === "split") {
                const halves = splitAtPunctuation(text);
                if (halves) {
                  pending.unshift(...halves.map((half) => ({ text: half, span: line })));
                  continue;
                }
              } else if (audio) {
                spoke = true;
                await queue(audio, 24000, 1);
                continue;
              }
            }
            model ??= await openModel();
            let request = { ...options, text };
            while (!cancelled) {
              const audio = await model.call("next", request);
              streaming = Boolean(audio);
              if (!audio || cancelled) break;
              request = undefined;
              spoke = true;
              await queue(audio.samples, audio.sampleRate, audio.channels);
            }
          } catch (error) {
            // A line already partly heard cannot be said again without repeating it.
            if (spoke) throw error;
            // Kitten 2's quantized Vulkan sampler can fail on just one sentence. Retry it
            // once with fresh sampling state, switching off Vulkan for subsequent lines too.
            if (!retried && String(error).includes("Kitten TTS 2 sampler has no finite logits")) {
              if (model.backend === "vulkan") {
                const previous = model;
                model = await openModel("cpu");
                await previous.dispose();
              }
              pending.unshift({ text, span: line, retried: true });
              continue;
            }
            // Supertonic refuses a character outside its vocabulary, naming it; drop and retry.
            const unknown = /no entry for codepoint (\d+)/.exec(String(error));
            const skipped =
              unknown && text.replaceAll(String.fromCodePoint(Number(unknown[1])), " ");
            // Kokoro refuses a stretch over its phoneme limit without splitting it itself.
            const halves = /exceeds \d+ symbols/.test(String(error)) && splitAtPunctuation(text);
            if (skipped && skipped !== text) {
              if (skipped.trim()) pending.unshift({ text: skipped, span: line });
            } else if (halves)
              pending.unshift(...halves.map((half) => ({ text: half, span: line })));
            else throw error;
          } finally {
            if (streaming) await model.call("close");
          }
        }
      } finally {
        await encoding;
      }
      if (encoder && !cancelled) {
        await emit(limiter.flush(), span);
        chunk(encoder.flush());
      }
      reply({ ok: true });
    }
  } catch (error) {
    reply({
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
});
// Exit teardown under in-flight native inference can crash, so terminate without it.
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
