export type LiveVoiceAudioListener = (pcm16: Uint8Array, isLast: boolean) => void;

export type ListenToRecording = (
  uri: string,
  onAudio: LiveVoiceAudioListener,
) => { remove(): void };

/** Audio of a recording as the microphone captures it. Absent where recorders only write a file. */
export const listenToRecording: ListenToRecording | undefined = undefined;
