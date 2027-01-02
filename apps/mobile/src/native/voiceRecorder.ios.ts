import { requireOptionalNativeModule } from "expo";
import { AudioModule, type RecorderState, type RecordingStatus } from "expo-audio";

import type { NativeVoiceRecorder } from "../features/voice-input/lazyVoiceRecorder";

const native = requireOptionalNativeModule<{
  readonly LiveVoiceRecorder?: new (
    destination: "local" | "environment",
  ) => NativeVoiceRecorder<RecordingStatus, RecorderState>;
}>("T3VoiceTranscription");

export function createVoiceRecorder(
  options: ConstructorParameters<typeof AudioModule.AudioRecorder>[0],
  destination: "local" | "environment",
) {
  return native?.LiveVoiceRecorder
    ? new native.LiveVoiceRecorder(destination)
    : new AudioModule.AudioRecorder(options);
}
