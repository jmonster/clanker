import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PrivateConnectionPass } from "@t3tools/contracts/privateConnection";
import { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { watchSharedItems } from "@t3tools/shared/clankerHelper";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";

export const ClankerDelivery = Schema.Struct({
  environmentId: Schema.String,
  alert: Schema.NullOr(Schema.Struct({ threadId: Schema.String, phase: Schema.String })),
  activity: Schema.NullOr(RelayAgentActivityAggregateState),
});
export type ClankerDelivery = typeof ClankerDelivery.Type;

const encodeDelivery = Schema.encodeEffect(Schema.fromJsonString(ClankerDelivery));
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

  return ClankerHelper.of({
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
