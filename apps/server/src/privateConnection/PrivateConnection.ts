import {
  DEFAULT_PRIVATE_CONNECTION_RELAYS,
  PRIVATE_CONNECTION_PROTOCOL,
  PrivateConnectionError,
  type PrivateConnectionInvitation,
  PrivateConnectionPath,
  PrivateConnectionSettings,
  type PrivateConnectionState,
} from "@t3tools/contracts/privateConnection";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const SECRET_NAME = "private-connection";
const INVITATION_LIFETIME = Duration.minutes(5);
const INVITATION_LIMIT = Duration.seconds(15);

const Stored = Schema.Struct({
  /** This server's identity. A device knows the server by its public half. */
  secretKey: Schema.String,
  /** The state folder this was turned on in. In a copy it is off: two servers can't share a key. */
  enabledIn: Schema.NullOr(Schema.String),
  /** Null while the user hasn't changed them, so that a later version can have others. */
  relays: Schema.NullOr(PrivateConnectionSettings.fields.relays),
  relayTraffic: Schema.Boolean,
  devices: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
});
type Stored = typeof Stored.Type;
const decodeStored = Schema.decodeUnknownEffect(Schema.fromJsonString(Stored));
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(Stored));

type HostCommand =
  | { readonly type: "invite"; readonly seconds: number }
  | { readonly type: "welcome"; readonly device: string; readonly text: string }
  | { readonly type: "revoke"; readonly device: string };

const HostEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({ type: Schema.Literal("invited"), invitation: Schema.String }),
  Schema.Struct({ type: Schema.Literal("joined"), device: Schema.String, name: Schema.String }),
  Schema.Struct({ type: Schema.Literal("admitted"), device: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("path"),
    device: Schema.String,
    path: PrivateConnectionPath,
    address: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("left"), device: Schema.String }),
]);
type HostEvent = typeof HostEvent.Type;
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(HostEvent));

class HostExited extends Schema.TaggedError<HostExited>()("HostExited", {
  exitCode: Schema.Number,
  stderr: Schema.String,
}) {
  override get message(): string {
    return `pixelbrite-link exited with code ${this.exitCode}.`;
  }
}

interface Current {
  readonly stored: Stored;
  readonly connections: ReadonlyMap<
    string,
    { readonly path: typeof PrivateConnectionPath.Type; readonly address: string }
  >;
  readonly problem: PrivateConnectionState["problem"];
}

/**
 * Runs Pixel Brite Link's `pixelbrite-link`, which carries connections from the user's
 * admitted devices to this server's loopback port. To the server they are ordinary clients.
 */
export class PrivateConnection extends Context.Service<
  PrivateConnection,
  {
    /** The settings and the devices, now and on each change. */
    readonly state: Stream.Stream<PrivateConnectionState>;
    readonly configure: (
      settings: PrivateConnectionSettings,
    ) => Effect.Effect<void, PrivateConnectionError>;
    /** Makes a link that admits one device and pairs it with this server. */
    readonly invite: Effect.Effect<PrivateConnectionInvitation, PrivateConnectionError>;
    /** Ends a device's connections and admits it no longer. */
    readonly remove: (deviceId: string) => Effect.Effect<void, PrivateConnectionError>;
  }
>()("t3/privateConnection/PrivateConnection") {}

/** What the program accepts. It ends when it gets another. */
const isRelayUrl = (relay: string) => {
  const url = URL.parse(relay);
  if (url === null || url.username || url.password || url.search || url.hash) return false;
  const isHere = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  return url.protocol === "https:" || (isHere && url.protocol === "http:");
};

const relaysOf = (stored: Stored) => stored.relays ?? DEFAULT_PRIVATE_CONNECTION_RELAYS;

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

const make = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const { port: configuredPort, stateDir } = yield* ServerConfig.ServerConfig;
  const { address } = yield* HttpServer.HttpServer;
  const port = NetAddress.isInetAddress(address) ? address.port : configuredPort;
  const allowed = ManagedLimits.allowsRemoteClients(yield* ManagedPolicy.ManagedPolicy);
  const env = yield* HostProcess.Environment;
  const program = env.T3CODE_PIXELBRITE_LINK ?? "pixelbrite-link";
  const random = yield* SecureRandom.SecureRandom;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const fresh = Effect.map(random.randomBytes(32), (secretKey): Stored => ({
    secretKey: Hex.encode(secretKey),
    enabledIn: null,
    relays: null,
    relayTraffic: true,
    devices: [],
  }));
  const current = yield* SubscriptionRef.make<Current>({
    stored: yield* secrets.get(SECRET_NAME).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => fresh,
          onSome: (bytes) => decodeStored(new TextDecoder().decode(bytes)),
        }),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read the private connection", { cause }).pipe(
          Effect.andThen(fresh),
        ),
      ),
    ),
    connections: new Map(),
    problem: null,
  });
  /** Devices the program was told to let in. It says when each is. */
  const welcomed = yield* Ref.make<ReadonlyMap<string, Stored["devices"][number]>>(new Map());
  const hostCommands = yield* Ref.make<Queue.Queue<HostCommand> | null>(null);
  const invitations = yield* Queue.sliding<string>(1);
  const inviting = yield* Semaphore.make(1);
  const configuring = yield* Semaphore.make(1);
  const supervisor = yield* FiberHandle.make();

  const isEnabled = (stored: Stored) => allowed && stored.enabledIn === stateDir;

  const save = Effect.fn("PrivateConnection.save")(
    function* (change: (stored: Stored) => Stored) {
      yield* SubscriptionRef.updateEffect(current, (value) => {
        const stored = change(value.stored);
        return encodeStored(stored).pipe(
          Effect.flatMap((json) => secrets.set(SECRET_NAME, new TextEncoder().encode(json))),
          Effect.as({ ...value, stored }),
        );
      });
    },
    Effect.mapError((cause) => new PrivateConnectionError({ reason: "storage", cause })),
  );

  const setConnection = (
    device: string,
    connection: (HostEvent & { readonly type: "path" }) | null,
  ) =>
    SubscriptionRef.update(current, (value) => {
      const connections = new Map(value.connections);
      if (connection === null) connections.delete(device);
      else connections.set(device, { path: connection.path, address: connection.address });
      return { ...value, connections };
    });

  const send = Effect.fnUntraced(function* (command: HostCommand) {
    const commands = yield* Ref.get(hostCommands);
    if (commands === null) return false;
    return yield* Queue.offer(commands, command);
  });

  const invite = Effect.fn("PrivateConnection.invite")(function* () {
    const notRunning = new PrivateConnectionError({ reason: "not_running" });
    yield* Queue.clear(invitations);
    const expiresAt = DateTime.addDuration(yield* DateTime.now, INVITATION_LIFETIME);
    const invitation = yield* send({
      type: "invite",
      seconds: Duration.toSeconds(INVITATION_LIFETIME),
    }).pipe(
      Effect.flatMap((sent) => (sent ? Queue.take(invitations) : Effect.fail(notRunning))),
      Effect.timeoutOrElse({ duration: INVITATION_LIMIT, orElse: () => Effect.fail(notRunning) }),
    );
    return { url: `${PRIVATE_CONNECTION_PROTOCOL}//${invitation}`, expiresAt };
  }, inviting.withPermit);

  const takeWelcomed = (device: string) =>
    Ref.modify(welcomed, (devices) => {
      const rest = new Map(devices);
      rest.delete(device);
      return [devices.get(device), rest] as const;
    });

  /** Lets a device in, and hands it the code that signs it in to this server. */
  const admit = Effect.fn("PrivateConnection.admit")(
    function* (device: string, name: string) {
      const { credential } = yield* auth.createPairingLink({
        label: name,
        subject: EnvironmentAuth.PRIVATE_DEVICE_SUBJECT_PREFIX + device,
      });
      yield* Ref.update(welcomed, (devices) => new Map(devices).set(device, { id: device, name }));
      yield* send({ type: "welcome", device, text: credential });
    },
    (admitted, device) => Effect.onError(admitted, () => send({ type: "revoke", device })),
  );

  /** Keeps a device that the program has let in. */
  const keep = Effect.fn("PrivateConnection.keep")(
    function* (id: string) {
      const device = yield* takeWelcomed(id);
      if (device === undefined) return;
      yield* save((stored) => ({ ...stored, devices: [...stored.devices, device] }));
    },
    (kept, device) => Effect.onError(kept, () => send({ type: "revoke", device })),
  );

  // Untraced, as is `runHost`: both last as long as the program does.
  const hear = Effect.fnUntraced(function* (event: HostEvent) {
    switch (event.type) {
      case "ready":
        return yield* SubscriptionRef.update(current, (value) => ({ ...value, problem: null }));
      case "invited":
        return yield* Queue.offer(invitations, event.invitation);
      case "joined":
        return yield* admit(event.device, event.name);
      case "admitted":
        return yield* keep(event.device);
      case "path":
        return yield* setConnection(event.device, event);
      case "left":
        yield* takeWelcomed(event.device);
        return yield* setConnection(event.device, null);
    }
  });

  const runHost = Effect.gen(function* () {
    const { stored } = yield* SubscriptionRef.get(current);
    const commands = yield* Queue.unbounded<HostCommand>();
    const config = {
      secret_key: stored.secretKey,
      port,
      relays: relaysOf(stored),
      relay_traffic: stored.relayTraffic,
      devices: stored.devices.map((device) => device.id),
    };
    const child = yield* spawner.spawn(
      ChildProcess.make(program, ["host"], {
        shell: false,
        stdin: {
          stream: Stream.succeed<unknown>(config).pipe(
            Stream.concat(Stream.fromQueue(commands)),
            Stream.map(line),
            Stream.encodeText,
          ),
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    yield* Effect.acquireRelease(Ref.set(hostCommands, commands), () =>
      Ref.set(hostCommands, null).pipe(
        Effect.andThen(
          SubscriptionRef.update(current, (value) => ({ ...value, connections: new Map() })),
        ),
      ),
    );
    const stderr = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.forkScoped,
    );
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((text) =>
        decodeEvent(text).pipe(
          Effect.flatMap(hear),
          Effect.catch((cause) => Effect.logWarning("Private connection event failed", { cause })),
        ),
      ),
    );
    return yield* new HostExited({
      exitCode: Number(yield* child.exitCode),
      stderr: yield* Fiber.join(stderr),
    });
  }).pipe(Effect.scoped);

  const isNotInstalled = (error: unknown) =>
    PlatformError.isPlatformError(error) && error.reason._tag === "NotFound";

  const supervise = runHost.pipe(
    Effect.tapError((cause) =>
      SubscriptionRef.update(current, (value) => ({
        ...value,
        problem: isNotInstalled(cause) ? ("not_installed" as const) : ("stopped" as const),
      })).pipe(
        Effect.andThen(Effect.logWarning("The private connection's program ended", { cause })),
      ),
    ),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- background supervisor: the program must come back; the capped backoff ends with the supervisor's fiber
    Effect.retry({
      schedule: Schedule.exponential("1 second").pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, Duration.minutes(1))),
        ),
      ),
      while: (error) => !isNotInstalled(error),
    }),
    Effect.ignore,
  );

  const restart = Effect.gen(function* () {
    const { stored } = yield* SubscriptionRef.get(current);
    // The port and the key pass from one host to the next, so the first one has to be gone.
    yield* FiberHandle.clear(supervisor);
    yield* SubscriptionRef.update(current, (value) => ({ ...value, problem: null }));
    if (isEnabled(stored)) yield* FiberHandle.run(supervisor, supervise);
  });
  yield* restart;

  return PrivateConnection.of({
    state: SubscriptionRef.changes(current).pipe(
      Stream.map(({ stored, connections, problem }) => ({
        enabled: isEnabled(stored),
        relays: relaysOf(stored),
        relayTraffic: stored.relayTraffic,
        devices: stored.devices.map((device) => ({
          ...device,
          connection: connections.get(device.id) ?? null,
        })),
        problem,
      })),
    ),
    configure: Effect.fn("PrivateConnection.configure")(function* (settings) {
      if (settings.enabled && !allowed) {
        return yield* new PrivateConnectionError({ reason: "policy" });
      }
      if (settings.relays.length > 16 || !settings.relays.every(isRelayUrl)) {
        return yield* new PrivateConnectionError({ reason: "invalid_relay" });
      }
      yield* save((stored) => ({
        ...stored,
        enabledIn: settings.enabled ? stateDir : null,
        relays: Equal.equals(settings.relays, DEFAULT_PRIVATE_CONNECTION_RELAYS)
          ? null
          : settings.relays,
        relayTraffic: settings.relayTraffic,
      }));
      yield* restart;
    }, configuring.withPermits(1)),
    invite: invite(),
    remove: Effect.fn("PrivateConnection.remove")(function* (deviceId) {
      yield* save((stored) => ({
        ...stored,
        devices: stored.devices.filter((device) => device.id !== deviceId),
      }));
      const subject = EnvironmentAuth.PRIVATE_DEVICE_SUBJECT_PREFIX + deviceId;
      // A device that removes itself ends its own request here.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const sessions = yield* auth.listSessions();
          yield* Effect.forEach(
            sessions.filter((session) => session.subject === subject),
            (session) => auth.revokeSession(session.sessionId),
            { discard: true },
          );
        }).pipe(
          Effect.mapError((cause) => new PrivateConnectionError({ reason: "storage", cause })),
          Effect.ensuring(send({ type: "revoke", device: deviceId })),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(PrivateConnection, make);
