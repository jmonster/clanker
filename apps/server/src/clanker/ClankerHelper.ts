import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PrivateConnectionPass } from "@t3tools/contracts/privateConnection";
import { MessageRecipient } from "@t3tools/contracts/rpc";
import { conversationRoute } from "@t3tools/contracts/orchestrationV2";
import { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { watchSharedItems } from "@t3tools/shared/clankerHelper";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as SqlError from "effect/sql/SqlError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Messenger from "./Messenger.ts";
import * as AppleMessages from "./AppleMessages.ts";
import * as ProcessRunner from "../processRunner.ts";

export const ClankerDelivery = Schema.Struct({
  environmentId: Schema.String,
  alert: Schema.NullOr(Schema.Struct({ threadId: Schema.String, phase: Schema.String })),
  activity: Schema.NullOr(RelayAgentActivityAggregateState),
});
export type ClankerDelivery = typeof ClankerDelivery.Type;

const decodeRecipients = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(MessageRecipient)));
const encodeDelivery = Schema.encodeEffect(Schema.fromJsonString(ClankerDelivery));
const encodePath = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const encodePass = Schema.encodeEffect(Schema.fromJsonString(PrivateConnectionPass));

export class ClankerHelperError extends Schema.TaggedError<ClankerHelperError>()(
  "ClankerHelperError",
  { command: Schema.String, exitCode: Schema.NullOr(Schema.Number) },
) {
  override get message(): string {
    return `Clanker's Mac helper ended ${this.command} with code ${this.exitCode}.`;
  }
}

type HelperError = ClankerHelperError | ProcessRunner.ProcessRunError | Schema.SchemaError;

/**
 * Clanker's signed Mac program, for what only a signed one may do: read and write the user's iCloud
 * Keychain, and alert their phones with a key from it. Null on other machines.
 */
export class ClankerHelper extends Context.Service<
  ClankerHelper,
  {
    readonly conversations?: AppleMessages.AppleMessages;
    readonly messageAsset?: (id: string) => Effect.Effect<string, HelperError>;
    readonly recipients?: (
      query: string,
      messenger?: boolean,
    ) => Effect.Effect<readonly MessageRecipient[], HelperError | SqlError.SqlError>;
    readonly reply?: (reply: {
      chat?: number;
      route?: string;
      recipient?: string;
      text: string;
      files: readonly string[];
    }) => Effect.Effect<ThreadId | undefined, HelperError>;
    /** Each Mac's copy of the user's settings, this one's among them. */
    readonly settings: Effect.Effect<ReadonlyArray<string>, HelperError>;
    /** Emits at once, and again when a Mac changed its copy. */
    readonly settingsChanges: Stream.Stream<void>;
    readonly shareSettings: (
      environmentId: EnvironmentId,
      copy: string,
    ) => Effect.Effect<void, HelperError>;
    /** Shares this Mac's pass in place of the one before, or takes it back. */
    readonly sharePass: (
      environmentId: EnvironmentId,
      pass: PrivateConnectionPass | null,
    ) => Effect.Effect<void, HelperError>;
    /** Alerts the user's phones of a device that waits to connect to this Mac, or that did. */
    readonly alertOfDevice: (what: "waiting" | "joined") => Effect.Effect<void, HelperError>;
    /** Alerts the user's phones and updates this Mac's card on them. */
    readonly send: (delivery: ClankerDelivery) => Effect.Effect<void, HelperError>;
  } | null
>()("t3/clanker/ClankerHelper") {}

const SETTINGS = "Clanker Mac Settings";

const make = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const command = env.CLANKER_HELPER;
  // Agents get this server's environment. One that starts a server of its own would act as this Mac.
  delete env.CLANKER_HELPER;
  const messenger = env.CLANKER_MESSENGER;
  delete env.CLANKER_MESSENGER;
  if (!command || (yield* HostProcess.Platform) !== "darwin") return null;
  const runner = yield* ProcessRunner.ProcessRunner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const run = Effect.fn("ClankerHelper.run")(function* (args: ReadonlyArray<string>, stdin = "") {
    const { code, stdout } = yield* runner.run({ command, args, stdin, timeout: "45 seconds" });
    if (code !== 0) {
      return yield* new ClankerHelperError({ command: args[0] ?? "", exitCode: code });
    }
    return stdout;
  });

  const facebook = messenger ? yield* Messenger.make(messenger, spawner) : undefined;
  return ClankerHelper.of({
    conversations: yield* AppleMessages.make(command, spawner, facebook),
    messageAsset: Effect.fn("ClankerHelper.messageAsset")(function* (id: string) {
      const media = /^fb-(thumbnail|preview|file)-(\d+-\d+-(\d+)-\d+-\d+)$/.exec(id);
      if (!media || !facebook)
        return yield* run(["message-asset", id]).pipe(Effect.map((data) => data.trim()));
      const file = yield* facebook.media("fb-file-" + media[2]).pipe(Effect.option);
      if (file._tag === "None")
        return yield* new ClankerHelperError({ command: "message-asset", exitCode: null });
      if (media[1] !== "file") {
        const rendered = yield* run(["messenger-photo", media[1]!, media[3]!], file.value).pipe(
          Effect.option,
        );
        if (rendered._tag === "Some") return rendered.value.trim();
      }
      return yield* encodePath(file.value);
    }),
    recipients: Effect.fn("ClankerHelper.recipients")(function* (query, useMessenger) {
      if (useMessenger) return facebook ? yield* facebook.recipients(query) : [];
      return yield* run(["message-recipients"], query).pipe(Effect.flatMap(decodeRecipients));
    }),
    reply: Effect.fn("ClankerHelper.reply")((reply) =>
      run(["reply"], JSON.stringify(reply)).pipe(
        Effect.map((value) =>
          conversationRoute(value.trim()) ? ThreadId.make(value.trim()) : undefined,
        ),
      ),
    ),
    settings: run(["shared", SETTINGS]).pipe(
      Effect.map((lines) => lines.split("\n").filter(Boolean)),
    ),
    settingsChanges: watchSharedItems(command).pipe(
      Stream.filter((kind) => kind === SETTINGS),
      Stream.map(() => undefined),
      Stream.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
    shareSettings: Effect.fn("ClankerHelper.shareSettings")(function* (environmentId, copy) {
      yield* run(["share", SETTINGS, environmentId], copy);
    }),
    sharePass: Effect.fn("ClankerHelper.sharePass")(function* (environmentId, pass) {
      yield* run(
        ["share", "Clanker Pass", environmentId],
        pass === null ? "" : yield* encodePass(pass),
      );
    }),
    alertOfDevice: Effect.fn("ClankerHelper.alertOfDevice")(function* (what) {
      yield* run(["device", what]);
    }),
    send: Effect.fn("ClankerHelper.send")(function* (delivery) {
      yield* run(["send"], yield* encodeDelivery(delivery));
    }),
  });
});

export const layer = Layer.effect(ClankerHelper, make).pipe(Layer.provide(ProcessRunner.layer));
