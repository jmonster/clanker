import {
  AppleMessagesAction,
  AppleMessagesState,
  MessageLinkPreview,
} from "@t3tools/contracts/ipc";
import { PrivateConnectionPass } from "@t3tools/contracts/privateConnection";
import { watchSharedItems } from "@t3tools/shared/clankerHelper";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { getHostEnvironmentId } from "./localEnvironment.ts";

const SETTINGS = "Clanker App Settings";

const decodeServerSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Struct({ iCloudSync: Schema.optionalKey(Schema.Unknown) })),
);

class ClankerSharedError extends Schema.TaggedError<ClankerSharedError>()("ClankerSharedError", {
  command: Schema.String,
  code: Schema.Number,
}) {
  override get message(): string {
    return `Clanker's Mac helper ended ${this.command} with code ${this.code}.`;
  }
}

const decodePass = Schema.decodeUnknownEffect(Schema.fromJsonString(PrivateConnectionPass));
const decodeMessagesState = Schema.decodeEffect(Schema.fromJsonString(AppleMessagesState));

/** Runs the signed program that may use the user's iCloud Keychain. Null where there is none. */
const runHelper = Effect.fnUntraced(function* (args: ReadonlyArray<string>, stdin = "") {
  const { CLANKER_HELPER } = yield* HostProcess.Environment;
  if (!CLANKER_HELPER) return null;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(CLANKER_HELPER, args, {
      shell: false,
      stdin: { stream: Stream.make(stdin).pipe(Stream.encodeText) },
      stderr: "ignore",
    }),
  );
  const lines = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
  const code = Number(yield* child.exitCode);
  // A Keychain that can't be read must not pass for an empty one.
  if (code !== 0) return yield* new ClankerSharedError({ command: args[0]!, code });
  return lines.split("\n").filter(Boolean);
}, Effect.scoped);

/** Tells the windows when iCloud Keychain changes, so that they needn't look. */
export const listen = Effect.gen(function* () {
  const { CLANKER_HELPER } = yield* HostProcess.Environment;
  if (!CLANKER_HELPER) return;
  const windows = yield* ElectronWindow.ElectronWindow;
  yield* watchSharedItems(CLANKER_HELPER).pipe(
    Stream.runForEach((kind) => windows.sendAll(IpcChannels.SHARED_ITEMS_CHANGE_CHANNEL, kind)),
    Effect.forkScoped,
  );
});

/** The passes of the user's other Macs. */
export const getPrivateConnectionPasses = makeIpcMethod({
  channel: IpcChannels.GET_PRIVATE_CONNECTION_PASSES_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(Schema.String),
  handler: Effect.fn("desktop.ipc.clankerShared.passes")(function* () {
    const lines = (yield* runHelper(["shared", "Clanker Pass"])) ?? [];
    const own = yield* getHostEnvironmentId.handler(undefined);
    return yield* Effect.filter(lines, (line) =>
      decodePass(line).pipe(Effect.map((pass) => pass.environmentId !== own)),
    );
  }),
});

const decodeMessageLink = Schema.decodeEffect(
  Schema.fromJsonString(Schema.NullOr(MessageLinkPreview)),
);

export const messageLinkPreview = makeIpcMethod({
  channel: IpcChannels.MESSAGE_LINK_PREVIEW_CHANNEL,
  payload: Schema.String.check(Schema.isMaxLength(4096)),
  result: Schema.NullOr(MessageLinkPreview),
  handler: Effect.fn("desktop.ipc.messageLinkPreview")(function* (url) {
    const lines = yield* runHelper(["message-link-preview"], url);
    return lines?.[0] ? yield* decodeMessageLink(lines[0]) : null;
  }),
});

export const messageLocation = makeIpcMethod({
  channel: IpcChannels.MESSAGE_LOCATION_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.messageLocation")(function* () {
    return (yield* runHelper(["message-location"]))?.[0] ?? null;
  }),
});

export const appleMessages = makeIpcMethod({
  channel: IpcChannels.APPLE_MESSAGES_CHANNEL,
  payload: AppleMessagesAction,
  result: Schema.NullOr(AppleMessagesState),
  handler: Effect.fn("desktop.ipc.appleMessages")(function* (action) {
    const lines = yield* runHelper(["messages-settings", action]);
    return lines?.[0] ? yield* decodeMessagesState(lines[0]) : null;
  }),
});

export const getSharedSettings = makeIpcMethod({
  channel: IpcChannels.GET_SHARED_SETTINGS_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(
    Schema.Struct({
      device: Schema.String,
      enabled: Schema.Boolean,
      copies: Schema.Array(Schema.String),
    }),
  ),
  handler: Effect.fn("desktop.ipc.clankerShared.settings")(function* () {
    const copies = yield* runHelper(["shared", SETTINGS]);
    const device = yield* getHostEnvironmentId.handler(undefined);
    if (copies === null || typeof device !== "string") return null;
    const { serverSettingsPath } = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    // The server's setting is for the whole Mac. The file leaves out what has its default.
    const enabled = yield* fileSystem.readFileString(serverSettingsPath).pipe(
      Effect.flatMap((text) => decodeServerSettings(text)),
      Effect.map(({ iCloudSync }) => iCloudSync !== false),
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" ? Effect.succeed(true) : Effect.fail(cause),
      }),
    );
    return { device, enabled, copies };
  }),
});

export const shareSettings = makeIpcMethod({
  channel: IpcChannels.SHARE_SETTINGS_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.clankerShared.shareSettings")(function* (copy) {
    const device = yield* getHostEnvironmentId.handler(undefined);
    if (typeof device === "string") yield* runHelper(["share", SETTINGS, device], copy);
  }),
});
