import { translatableMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechUpload } from "@t3tools/shared/speech";

import type { ListenToRecording } from "../../native/liveVoiceAudio";

type LiveSpeechStream = {
  readonly feed: (pcm16: Uint8Array) => void;
  readonly finish: () => Promise<string>;
};

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly readM4a?: ((path: string) => Promise<Uint8Array>) | undefined;
  readonly decode: (uri: string) => Promise<Uint8Array>;
  readonly upload: (pcm: SpeechUpload, signal: AbortSignal) => Promise<string>;
  /** Delivers a recording's audio while it is captured. Absent when the recorder only writes a file. */
  readonly listen?: ListenToRecording | undefined;
  /** Null when the environment only takes finished recordings. */
  readonly openStream?: (options: {
    readonly signal: AbortSignal;
    readonly onText: (transcript: string) => void;
  }) => Promise<LiveSpeechStream | null>;
}): VoiceTranscriber {
  function check(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    if (!input.canSend()) {
      throw new VoiceTranscriptionError({
        code: "cancelled",
        ...translatableMessage(msg("Your transcription choice changed.")),
      });
    }
  }
  return {
    async prepare({ signal }) {
      check(signal);
      let locale = "auto";
      const ready = input.prepare(signal).then((resolved) => {
        check(signal);
        locale = resolved;
      });
      void ready.catch(() => {});
      let showText: ((transcript: string) => void) | undefined;
      // Connect while the microphone starts, so the first words do not wait for the stream.
      const opening = input.listen
        ? ready.then(() => input.openStream?.({ signal, onText: (text) => showText?.(text) }))
        : undefined;
      void opening?.catch(() => {});
      return {
        get locale() {
          return locale;
        },
        async start(uri, { signal, onText }) {
          showText = onText;
          // Listen before the microphone starts, so words spoken while the stream opens are kept.
          const early: Uint8Array[] = [];
          let feed: LiveSpeechStream["feed"] = (pcm) => void early.push(pcm);
          const ended = Promise.withResolvers<void>();
          const end = () => ended.resolve();
          const subscription = input.listen?.(uri, (pcm, isLast) => {
            if (pcm.length > 0) feed(pcm);
            if (isLast) end();
          });
          signal.addEventListener("abort", end, { once: true });
          try {
            await ready;
            check(signal);
            try {
              const stream = await opening;
              if (!stream) return null;
              for (const pcm of early.splice(0)) stream.feed(pcm);
              feed = stream.feed;
              await ended.promise;
              return await stream.finish();
            } catch {
              // The connection failed, but the finished recording can still be uploaded.
              check(signal);
              return null;
            }
          } finally {
            signal.removeEventListener("abort", end);
            subscription?.remove();
          }
        },
        async transcribe(uri, { signal }) {
          await ready;
          check(signal);
          const m4a = uri.endsWith(".m4a") ? input.readM4a : undefined;
          const decoded = await (m4a ?? input.decode)(uri);
          check(signal);
          if (!decoded.length || (!m4a && decoded.length % 2)) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          const text = await input.upload(m4a ? { m4a: decoded } : { s16le: decoded }, signal);
          check(signal);
          return text;
        },
      };
    },
  };
}
