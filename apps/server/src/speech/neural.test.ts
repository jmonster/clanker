// oxlint-disable effecttsgo/node-builtin-import -- the program under test is a file outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { loadSpeechModel } from "./neural.ts";

const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "neural-speech-"));
const path = NodePath.join(folder, "speech-Q8_0.gguf");
NodeFS.mkdirSync(NodePath.join(folder, "speech-neural", "encoder.aimodel"), { recursive: true });

/** A program that first says whether it is ready, then answers with what it was sent. */
const program = (ready: boolean) => {
  const file = NodePath.join(folder, `program-${ready}`);
  NodeFS.writeFileSync(
    file,
    `#!${process.execPath}
let held = Buffer.alloc(0);
let heard = "";
console.log(JSON.stringify({ ready: ${ready} }));
if (${ready}) process.stdin.on("data", (data) => {
  held = Buffer.concat([held, data]);
  while (held.length >= 5 && held.length >= 5 + held.readUInt32LE(1)) {
    const size = held.readUInt32LE(1), kind = String.fromCharCode(held[0]);
    const pcm = new Float32Array(new Uint8Array(held.subarray(5, 5 + size)).buffer);
    held = held.subarray(5 + size);
    if (kind === "b") heard = "";
    heard += pcm.join(" ");
    console.log(JSON.stringify({ b: {}, f: { committed: heard, tentative: "" }, e: { text: heard + "." }, t: { text: heard } }[kind]));
  }
});
`,
    { mode: 0o755 },
  );
  return file;
};
const native = `data:text/javascript,${encodeURIComponent(`export const TranscribeModel = { load: async () => ({
  capabilities: {}, supports: () => false, createSession: () => ({ dispose() {}, run: async () => ({ text: "" }) }) }) };`)}`;
const load = () => loadSpeechModel(path, new AbortController().signal, native);

afterEach(() => vi.unstubAllEnvs());

it("streams a recording through the Neural Engine's program", async () => {
  vi.stubEnv("T3CODE_NEURAL_SPEECH", program(true));
  const model = await load();
  try {
    expect(model.backend).toBe("Neural Engine");
    await model.begin({ timestamps: "none" }, false);
    expect(await model.feed(new Float32Array([0.5]))).toEqual({
      revision: 1,
      text: { committed: "0.5", tentative: "" },
    });
    expect(await model.feed(new Float32Array())).toEqual({ revision: 2, text: null });
    expect(await model.finish()).toBe("0.5.");
  } finally {
    await model.dispose();
  }
});

it("uses the other engine while macOS prepares the model", async () => {
  vi.stubEnv("T3CODE_NEURAL_SPEECH", program(false));
  const model = await load();
  expect(model.backend).not.toBe("Neural Engine");
  await model.dispose();
});
