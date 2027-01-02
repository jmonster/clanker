import { requireOptionalNativeModule } from "expo";

import type { ListenToRecording } from "./liveVoiceAudio";

const native = requireOptionalNativeModule<{
  readonly LiveVoiceRecorder?: unknown;
  addListener(
    event: "audio",
    listener: (event: {
      readonly uri: string;
      readonly pcm: Uint8Array;
      readonly isLast: boolean;
    }) => void,
  ): { remove(): void };
}>("T3VoiceTranscription");

export const listenToRecording: ListenToRecording | undefined = native?.LiveVoiceRecorder
  ? (uri, onAudio) =>
      native.addListener("audio", (event) => {
        if (event.uri === uri) onAudio(event.pcm, event.isLast);
      })
  : undefined;
