// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- like native.ts, inference needs a killable Promise boundary outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { loadNativeSpeechModel } from "./native.ts";

type LoadedModel = Awaited<ReturnType<typeof loadNativeSpeechModel>>;

type Answer = {
  readonly ready?: boolean;
  readonly committed?: string;
  readonly tentative?: string;
  readonly text?: string;
  readonly error?: string;
};

/** What the model answers in when it is ready, even just after the Mac starts. */
const READY_MS = 3_000;
/** The programs still preparing a model for this Mac, by its folder. */
const preparing = new Set<string>();

/**
 * Loads a model as `loadNativeSpeechModel` does, on the Neural Engine where
 * `native/neural-speech` and its copy of the model are installed. macOS prepares that copy
 * once, for a minute, and until then the model runs where it otherwise would.
 */
export async function loadSpeechModel(
  path: string,
  signal: AbortSignal,
  moduleUrl?: string,
  acceleration = "auto",
  vadPath?: string,
): Promise<LoadedModel> {
  if (acceleration === "auto") {
    const neural = await loadNeuralSpeechModel(path, signal);
    if (neural) return neural;
  }
  return await loadNativeSpeechModel(path, signal, moduleUrl, acceleration, vadPath);
}

async function loadNeuralSpeechModel(
  path: string,
  signal: AbortSignal,
): Promise<LoadedModel | undefined> {
  const program = process.env.T3CODE_NEURAL_SPEECH;
  const model = path.replace(/-Q8_0\.gguf$/, "-neural");
  if (!program || model === path || preparing.has(model)) return undefined;
  if (!NodeFS.existsSync(program) || !NodeFS.existsSync(NodePath.join(model, "encoder.aimodel")))
    return undefined;
  signal.throwIfAborted();

  const child = NodeChildProcess.spawn(program, [model], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = Promise.withResolvers<void>();
  let stopped = false;
  let pending: ReturnType<typeof Promise.withResolvers<Answer>> | undefined;
  const fail = (error: Error) => {
    stopped = true;
    pending?.reject(error);
    pending = undefined;
  };
  const ended = () => {
    fail(new Error("Speech process exited."));
    preparing.delete(model);
    exited.resolve();
  };
  child.once("error", ended);
  child.once("close", ended);
  // A write to a program that has ended reports here too, and "close" says it.
  child.stdin.on("error", () => undefined);
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    const request = pending;
    pending = undefined;
    try {
      const answer = JSON.parse(line) as Answer;
      if (answer.error === undefined) request?.resolve(answer);
      else request?.reject(new Error(answer.error));
    } catch (cause) {
      request?.reject(new Error("Invalid speech process response.", { cause }));
    }
  });
  const stop = () => {
    fail(new Error("Speech process stopped."));
    child.kill("SIGKILL");
  };

  const first = Promise.withResolvers<Answer>();
  pending = first;
  const slow = setTimeout(() => first.resolve({ ready: false }), READY_MS);
  const { ready } = await first.promise.catch((): Answer => ({ ready: false }));
  clearTimeout(slow);
  if (!ready) {
    // It ends by itself: at once when it is ready after all, or with the model prepared.
    if (!stopped) preparing.add(model);
    child.stdin.end();
    return undefined;
  }
  if (signal.aborted) {
    stop();
    signal.throwIfAborted();
  }
  signal.addEventListener("abort", stop, { once: true });
  child.once("close", () => signal.removeEventListener("abort", stop));

  const ask = (kind: "b" | "f" | "e" | "t", pcm?: Float32Array) => {
    if (stopped) return Promise.reject(new Error("Speech process stopped."));
    if (pending) return Promise.reject(new Error("Speech process is busy."));
    const request = Promise.withResolvers<Answer>();
    pending = request;
    const head = Buffer.alloc(5);
    head.write(kind, "latin1");
    head.writeUInt32LE(pcm?.byteLength ?? 0, 1);
    child.stdin.write(head);
    if (pcm?.length) child.stdin.write(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    return request.promise;
  };
  const text = async (answer: Promise<Answer>) => {
    const { text } = await answer;
    if (typeof text !== "string") throw new Error("Invalid speech process response.");
    return text;
  };
  let revision = 0;
  const nothing = JSON.stringify(["", ""]);
  let last = nothing;
  const begin = async () => {
    revision = 0;
    last = nothing;
    await ask("b");
  };
  return {
    backend: "Neural Engine",
    languages: ["en"],
    supportsStreaming: true,
    supportsLongForm: true,
    supportsTranslation: false,
    supportsVocabulary: false,
    begin,
    feed: async (pcm) => {
      const { committed, tentative } = await ask("f", pcm);
      if (typeof committed !== "string" || typeof tentative !== "string")
        throw new Error("Invalid speech stream response.");
      revision += 1;
      const heard = JSON.stringify([committed, tentative]);
      if (heard === last) return { revision, text: null };
      last = heard;
      return { revision, text: { committed, tentative } };
    },
    finish: () => text(ask("e")),
    reset: async () => {
      await pending?.promise.catch(() => undefined);
      await begin();
    },
    transcribe: async (pcm) => ({ text: await text(ask("t", pcm)) }),
    dispose: async () => {
      stop();
      await exited.promise;
    },
  };
}
