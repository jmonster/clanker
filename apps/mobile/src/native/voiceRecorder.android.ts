import { AudioModule } from "expo-audio";
import { createLiveVoiceRecorder } from "./voiceTranscription.android";

export function createVoiceRecorder(
  options: ConstructorParameters<typeof AudioModule.AudioRecorder>[0],
  destination: "local" | "environment",
) {
  return (
    (destination === "local" ? createLiveVoiceRecorder() : null) ??
    new AudioModule.AudioRecorder(options)
  );
}
