import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";

const LinkJson = Schema.StructWithRest(Schema.Struct({ port: Schema.Number }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
type LinkJson = typeof LinkJson.Type;

const Saved = Schema.fromJsonString(Schema.Array(LinkJson));
const decodeSaved = Schema.decodeUnknownEffect(Saved);
const encodeSaved = Schema.encodeEffect(Saved);
const decodeJoined = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ link: LinkJson, welcome: Schema.String })),
);
const decodeEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String, link: Schema.optionalKey(LinkJson) })),
);

export class DesktopPrivateConnectionError extends Schema.TaggedError<DesktopPrivateConnectionError>()(
  "DesktopPrivateConnectionError",
  { operation: Schema.Literals(["join", "save"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `The private connection could not ${this.operation}.`;
  }
}

/**
 * This computer's links to other machines by Pixel Brite Link. Each is a `pixelbrite-link`
 * program that carries one loopback port here to a server there.
 */
export class DesktopPrivateConnection extends Context.Service<
  DesktopPrivateConnection,
  {
    /** Opens the saved links. Electron can decrypt them only once it is ready. */
    readonly start: Effect.Effect<void>;
    readonly ports: Effect.Effect<ReadonlyArray<number>>;
    readonly join: (
      invitation: string,
    ) => Effect.Effect<
      { readonly port: number; readonly welcome: string },
      DesktopPrivateConnectionError
    >;
    readonly remove: (port: number) => Effect.Effect<void, DesktopPrivateConnectionError>;
    /** Tells every link a machine's present relays. The links to other machines ignore them. */
    readonly update: (invitation: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/privateConnection/DesktopPrivateConnection") {}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

const make = Effect.gen(function* () {
  const { path, stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const env = yield* HostProcess.Environment;
  const hostname = yield* HostProcess.Hostname;
  const platform = yield* HostProcess.Platform;
  const program = env.T3CODE_PIXELBRITE_LINK ?? "pixelbrite-link";
  const file = path.join(stateDir, "private-connection-links");

  const links = yield* Ref.make<ReadonlyMap<number, LinkJson>>(new Map());
  const running = yield* FiberMap.make<number>();
  const commands = yield* PubSub.unbounded<
    { readonly type: "pause" | "resume" } | { readonly type: "update"; readonly pass: string }
  >();
  const saving = yield* Semaphore.make(1);

  /** The other computer's user sees it. A Mac's hostname can be one that a router gave it. */
  const name = (
    platform === "darwin"
      ? spawner.string(
          ChildProcess.make("/usr/sbin/scutil", ["--get", "ComputerName"], { stderr: "ignore" }),
        )
      : Effect.succeed("")
  ).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map((given) => given.trim() || (hostname.split(".")[0] ?? hostname)),
  );

  const save = Effect.fn("DesktopPrivateConnection.save")(
    function* (change: (links: Map<number, LinkJson>) => void) {
      const next = new Map(yield* Ref.get(links));
      change(next);
      const encrypted = yield* safeStorage.encryptString(yield* encodeSaved([...next.values()]));
      // Renamed into place: each link has the only copy of this computer's key.
      yield* fileSystem.writeFile(`${file}.tmp`, encrypted, { mode: 0o600 });
      yield* fileSystem.rename(`${file}.tmp`, file);
      yield* Ref.set(links, next);
    },
    saving.withPermit,
    Effect.mapError((cause) => new DesktopPrivateConnectionError({ operation: "save", cause })),
  );

  const carry = Effect.fnUntraced(function* (port: number, ready: Deferred.Deferred<void>) {
    const link = (yield* Ref.get(links)).get(port);
    if (link === undefined) return;
    const child = yield* spawner.spawn(
      ChildProcess.make(program, ["device"], {
        shell: false,
        stdin: {
          stream: Stream.succeed<unknown>(link).pipe(
            Stream.concat(Stream.fromPubSub(commands)),
            Stream.map(line),
            Stream.encodeText,
          ),
        },
        stdout: "pipe",
        stderr: "ignore",
      }),
    );
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapEffect((text) => decodeEvent(text)),
      Stream.runForEach((event) =>
        event.type === "ready"
          ? Deferred.succeed(ready, undefined)
          : event.link === undefined
            ? Effect.void
            : save((all) => all.set(port, event.link!)),
      ),
    );
    return yield* Effect.fail(`pixelbrite-link exited with code ${yield* child.exitCode}.`);
  }, Effect.scoped);

  /** The effect it returns ends once the port answers. */
  const open = Effect.fnUntraced(function* (port: number) {
    const ready = yield* Deferred.make<void>();
    yield* FiberMap.run(
      running,
      port,
      carry(port, ready).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("A private connection's link ended", { port, cause }),
        ),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- the port is a saved address, so its program must come back; the capped backoff ends when the link is removed
        Effect.retry(
          Schedule.exponential("1 second").pipe(
            Schedule.modifyDelay(({ duration }) =>
              Effect.succeed(Duration.min(duration, Duration.minutes(1))),
            ),
          ),
        ),
        Effect.ignore,
      ),
    );
    return Deferred.await(ready);
  });

  const publish = Effect.runSyncWith(yield* Effect.context<never>());
  yield* powerMonitor.onSimpleEvent("suspend", () =>
    publish(PubSub.publish(commands, { type: "pause" })),
  );
  yield* powerMonitor.onSimpleEvent("resume", () =>
    publish(PubSub.publish(commands, { type: "resume" })),
  );

  return DesktopPrivateConnection.of({
    start: Effect.gen(function* () {
      if (!(yield* fileSystem.exists(file))) return;
      const saved = yield* fileSystem.readFile(file).pipe(
        Effect.flatMap(safeStorage.decryptString),
        Effect.flatMap((text) => decodeSaved(text)),
      );
      yield* Ref.set(links, new Map(saved.map((link) => [link.port, link])));
      yield* Effect.forEach(saved, ({ port }) => open(port), { discard: true });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read the private connection's links", { cause }),
      ),
      Effect.withSpan("DesktopPrivateConnection.start"),
    ),
    ports: Ref.get(links).pipe(Effect.map((all) => [...all.keys()])),
    join: Effect.fn("DesktopPrivateConnection.join")(function* (invitation) {
      const { link, welcome } = yield* spawner
        .string(
          ChildProcess.make(program, ["join", yield* name], {
            shell: false,
            stdin: { stream: Stream.make(`${invitation}\n`).pipe(Stream.encodeText) },
            stderr: "ignore",
          }),
        )
        .pipe(
          Effect.flatMap((text) => decodeJoined(text)),
          Effect.mapError(
            (cause) => new DesktopPrivateConnectionError({ operation: "join", cause }),
          ),
        );
      yield* save((all) => all.set(link.port, link));
      yield* Effect.flatten(open(link.port)).pipe(
        Effect.timeout("10 seconds"),
        Effect.mapError((cause) => new DesktopPrivateConnectionError({ operation: "join", cause })),
      );
      return { port: link.port, welcome };
    }),
    remove: Effect.fn("DesktopPrivateConnection.remove")(function* (port) {
      yield* save((all) => all.delete(port));
      yield* FiberMap.remove(running, port);
    }),
    update: Effect.fn("DesktopPrivateConnection.update")(function* (pass) {
      yield* PubSub.publish(commands, { type: "update", pass });
    }),
  });
});

export const layer = Layer.effect(DesktopPrivateConnection, make);
