import { translatableMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import {
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  type EnvironmentSpeechStatus,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
} from "@t3tools/contracts/speech";
import {
  getEnvironmentSpeechModels,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  requireCloudSpeechKey,
  transcribeCloudPcm,
  getEnvironmentSpeechStatus,
  getEnvironmentSpeechStreamUrl,
  openSpeechStream,
  prewarmEnvironmentSpeech,
  transcribeEnvironmentPcm,
  throwIfVoiceTranscriptionAborted,
  VoiceTranscriptionError,
  voiceDestinationDisconnected,
} from "@t3tools/client-runtime/voice-input";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { voiceM4aMode, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { requireOptionalNativeModule } from "expo";
import { File } from "expo-file-system";
import { fetch as expoFetch } from "expo/fetch";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { listenToRecording } from "../../native/liveVoiceAudio";
import { createEnvironmentTranscriber } from "./environmentTranscriber";
import { readVoiceGrant, writeVoiceGrant, type VoiceGrant } from "./voiceGrantStorage";

const storedGrant = Atom.make(Effect.promise(readVoiceGrant)).pipe(Atom.keepAlive);
const choice = Atom.make<VoiceGrant | null | undefined>(undefined).pipe(Atom.keepAlive);
export const voiceGrantAtom = Atom.make((get) => {
  const chosen = get(choice);
  if (chosen !== undefined) return chosen;
  return AsyncResult.getOrElse(get(storedGrant), () => null);
});

// A phone that lost its connection should upload the recording instead of waiting on the stream.
const STREAM_RESPONSE_TIMEOUT_MS = 10_000;

// The environment accepts a stream pass for five minutes.
const STREAM_ACCESS_MS = 4 * 60_000;
const STREAM_ACCESS_RENEWAL_MS = 90_000;
export const VOICE_PREWARM_INTERVAL_MS = 60_000;

let choiceRevision = 0;

type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;
/** OpenRouter has no default model, so a cloud choice without one is no choice at all. */
function cloudVoiceDestination(
  environmentId: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): CloudDestination | null {
  if (provider === "openrouter")
    return model ? { kind: "cloud", environmentId, provider, model } : null;
  return { kind: "cloud", environmentId, provider };
}

export function chooseVoiceDestination(
  environmentId: EnvironmentId | null,
  provider?: CloudSpeechProvider,
  model?: CloudSpeechModelId,
) {
  choiceRevision++;
  // A failed change must not leave the old destination armed in this session.
  appAtomRegistry.set(choice, null);
  const destination: VoiceTranscriptionDestination | null =
    environmentId === null
      ? null
      : provider
        ? cloudVoiceDestination(environmentId, provider, model)
        : { kind: "environment", environmentId };
  const grant: VoiceGrant | null = destination && { id: uuidv4(), destination };
  writeVoiceGrant(grant);
  appAtomRegistry.set(choice, grant);
}

export function pendingCloudVoiceChoice(
  id: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
) {
  const revision = ++choiceRevision;
  return () => {
    if (revision === choiceRevision) chooseVoiceDestination(id, provider, model);
  };
}

const native = requireOptionalNativeModule<{
  decodeRecording?: (uri: string) => Promise<Uint8Array>;
}>("T3VoiceTranscription");
export const hasEnvironmentVoiceCapture = typeof native?.decodeRecording === "function";

export function decodeRecording(uri: string) {
  if (!native?.decodeRecording)
    throw new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(msg("Update T3 Code to transcribe on an environment.")),
    });
  return native.decodeRecording(uri);
}

const voiceConnections = (capability: "voiceTranscription" | "cloudVoiceTranscription") =>
  Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const environment = get(environmentPresentations.presentationAtom(id));
      if (
        !hasEnvironmentVoiceCapture ||
        environment?.connection.phase !== "connected" ||
        !environment.serverConfig?.environment.capabilities[capability] ||
        !sessionHasScope(
          get(environmentSession.sessionStateAtom(id)),
          AuthOrchestrationOperateScope,
        )
      )
        return null;
      return Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    }),
  );
export const voiceConnectionAtom = voiceConnections("voiceTranscription");
export const cloudVoiceConnectionAtom = voiceConnections("cloudVoiceTranscription");

// React Native's XMLHttpRequest fetch follows redirects. Expo's native transport honors redirect: "error".
export function runSpeech<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
  canSend: () => boolean = () => true,
) {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        effect.pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (url, options) => {
            if (signal?.aborted || !canSend())
              throw new VoiceTranscriptionError({
                code: "cancelled",
                ...translatableMessage(msg("Your transcription choice changed.")),
              });
            return expoFetch(url, { ...options, redirect: "error" });
          }),
          Effect.provide(context),
        ),
      ),
    ),
    { signal },
  );
}

/** The granted environment's connection while it can load a local speech model. */
export const voicePrewarmConnectionAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  return grant?.destination.kind === "environment"
    ? get(voiceConnectionAtom(grant.destination.environmentId))
    : null;
});

type StreamAccess = {
  readonly expiresAt: number;
  readonly status: Promise<EnvironmentSpeechStatus>;
  /** Null when the environment only takes finished recordings. */
  readonly url: Promise<string | null>;
};
const streamAccesses = new WeakMap<PreparedConnection, StreamAccess>();

/** What a recording needs before it can stream, kept so that starting one asks for nothing. */
function streamAccess(
  prepared: PreparedConnection,
  canSend: () => boolean,
  validForMs = 0,
): StreamAccess {
  const held = streamAccesses.get(prepared);
  if (held && held.expiresAt - Date.now() > validForMs) return held;
  const status = runSpeech(getEnvironmentSpeechStatus(prepared), undefined, canSend);
  const url = status.then((current) =>
    listenToRecording &&
    current.supported &&
    current.state !== "missing-model" &&
    current.supportsStreamPcm16 &&
    (current.supportsStreaming || current.supportsBufferedStreaming)
      ? runSpeech(getEnvironmentSpeechStreamUrl(prepared), undefined, canSend)
      : null,
  );
  const access = { expiresAt: Date.now() + STREAM_ACCESS_MS, status, url };
  streamAccesses.set(prepared, access);
  const forget = () => {
    if (streamAccesses.get(prepared) === access) streamAccesses.delete(prepared);
  };
  // Only a pass is worth keeping. Anything else may have changed by the next recording.
  void url.then((value) => {
    if (value === null) forget();
  }, forget);
  return access;
}

/** Stops waiting when the recording is cancelled; the shared request carries on. */
async function untilAborted<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<void>();
  const abort = () => aborted.resolve();
  signal.addEventListener("abort", abort, { once: true });
  try {
    throwIfVoiceTranscriptionAborted(signal);
    await Promise.race([request, aborted.promise]);
    throwIfVoiceTranscriptionAborted(signal);
    return await request;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Readies the granted environment's model and stream while a composer's mic is on screen. */
export function prewarmVoiceDestination(prepared: PreparedConnection, canStart: () => boolean) {
  const canSend = () => canStart() && appAtomRegistry.get(voicePrewarmConnectionAtom) === prepared;
  prewarmEnvironmentSpeech(prepared, (effect) => runSpeech(effect), canSend);
  renewVoiceStreamAccess(prepared, canStart);
}

/** Keeps the pass fresh without touching the model, which the environment unloads when idle. */
export function renewVoiceStreamAccess(prepared: PreparedConnection, canStart: () => boolean) {
  const canSend = () => canStart() && appAtomRegistry.get(voicePrewarmConnectionAtom) === prepared;
  if (canSend()) streamAccess(prepared, canSend, STREAM_ACCESS_RENEWAL_MS);
}

function environmentTranscriber(
  prepared: PreparedConnection,
  canSend: () => boolean,
  cloud?: CloudDestination,
) {
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  const mode = voiceM4aMode(prepared.descriptor?.capabilities);
  const useM4a = mode === "decode" || (mode === "passthrough" && provider !== undefined);
  let access: StreamAccess | undefined;
  return createEnvironmentTranscriber({
    canSend,
    listen: listenToRecording,
    openStream: async ({ signal, onText }) => {
      const url = access ? await untilAborted(access.url, signal) : null;
      if (url === null) return null;
      return openSpeechStream({
        url,
        options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        audioEncoding: "pcm16",
        signal,
        canSend,
        onText: ({ committed, tentative }) => onText(committed + tentative),
        // `finish` rejects with the same failure once the recording stops.
        onError: () => streamAccesses.delete(prepared),
        responseTimeoutMs: STREAM_RESPONSE_TIMEOUT_MS,
      });
    },
    prepare: async (signal) => {
      if (provider) {
        await runSpeech(requireCloudSpeechKey(prepared, provider), signal, canSend);
        return "auto";
      }
      access = streamAccess(prepared, canSend);
      const status = await untilAborted(access.status, signal);
      if (!status.supported)
        throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
      if (status.state === "missing-model")
        throw new VoiceTranscriptionError({
          code: "unavailable",
          ...translatableMessage(
            msg(
              "Install a transcription model for this environment in Settings → Voice, then try again.",
            ),
          ),
        });
      return status.languages
        ? effectiveSpeechLanguage(
            {
              languages: status.languages,
              supportsLanguageDetection: status.supportsLanguageDetection ?? false,
            },
            "auto",
          )
        : "auto";
    },
    readM4a: useM4a ? (uri) => new File(uri).bytes() : undefined,
    decode: decodeRecording,
    upload: async (pcm, signal) =>
      (
        await runSpeech(
          provider
            ? transcribeCloudPcm(
                prepared,
                provider,
                pcm,
                DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                canSend,
                model,
              )
            : transcribeEnvironmentPcm(
                prepared,
                pcm,
                DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                canSend,
              ),
          signal,
          canSend,
        )
      ).text,
  });
}

const speechAtom = <A, E>(
  id: EnvironmentId,
  read: (prepared: PreparedConnection) => Effect.Effect<A, E, HttpClient.HttpClient>,
  connectionAtom = voiceConnectionAtom,
) =>
  Atom.make((get) => {
    const prepared = get(connectionAtom(id));
    return prepared
      ? Effect.tryPromise({
          try: (signal) => runSpeech(read(prepared), signal),
          catch: (cause) =>
            new VoiceTranscriptionError({
              code: "unavailable",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        })
      : Effect.succeed(null);
  });

export const voiceSpeechStatusAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, getEnvironmentSpeechStatus),
);
export const cloudVoiceKeysAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, getCloudSpeechKeys, cloudVoiceConnectionAtom),
);
export const cloudVoiceModelsAtom = Atom.family((id: EnvironmentId | null) =>
  id === null
    ? Atom.make(Effect.succeed(null))
    : speechAtom(id, getCloudSpeechModels, cloudVoiceConnectionAtom),
);
export const voiceSpeechModelsAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared)),
);
// Fetched once for the model sheet; download progress polls the lighter list above.
export const voiceSpeechBenchmarksAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared, true)),
);

/** Names the granted environment while it is out of reach, so the mic stays and can say so. */
export const disconnectedVoiceDestinationAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled === false)
    return null;
  const grant = get(voiceGrantAtom);
  if (!grant || !hasEnvironmentVoiceCapture) return null;
  const environment = get(
    environmentPresentations.presentationAtom(grant.destination.environmentId),
  );
  return environment && voiceDestinationDisconnected(environment.connection.phase)
    ? environment.entry.target.label
    : null;
});

// null selects on-device; a grant with no usable transcriber must never fall back.
export const voiceRouteAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  if (!grant) return null;
  const cloud = grant.destination.kind === "cloud" ? grant.destination : undefined;
  const connectionAtom = (cloud ? cloudVoiceConnectionAtom : voiceConnectionAtom)(
    grant.destination.environmentId,
  );
  const connection = get(connectionAtom);
  const registry = get.registry;
  return {
    transcriber:
      connection &&
      environmentTranscriber(
        connection,
        () => registry.get(voiceGrantAtom) === grant && registry.get(connectionAtom) === connection,
        cloud,
      ),
  };
});
