import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PRIVATE_CONNECTION_PROTOCOL } from "@t3tools/contracts/privateConnection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";

import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import { isPrivateAddress, privatePorts } from "./privateAddress.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRoutes, routeHttpBaseUrl } from "./routes.ts";

/**
 * This device's links by Pixel Brite Link. Each is a loopback port here that reaches the
 * server on another machine, so the rest of the app sees a route to `http://127.0.0.1:<port>`.
 */
export interface PrivateConnectionLinks {
  readonly ports: () => ReadonlyArray<number>;
  /** Gets this device let in. `welcome` is the code that pairs it with the server at `port`. */
  readonly join: (
    invitation: string,
  ) => Promise<{ readonly port: number; readonly welcome: string }>;
  readonly remove: (port: number) => Promise<void>;
  /** Tells every link a machine's present relays. The links to other machines ignore them. */
  readonly update: (invitation: string) => Promise<void>;
}

export class PrivateConnectionJoinError extends Schema.TaggedError<PrivateConnectionJoinError>()(
  "PrivateConnectionJoinError",
  {
    message: Schema.String,
    i18nMessage: MarkedText,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/** `links` is null in an app that can't make any. */
export const make = (links: PrivateConnectionLinks | null) => {
  /** Ports whose route is still being saved. */
  const joining = new Set<number>();
  for (const port of links?.ports() ?? []) privatePorts.add(port);

  const join = Effect.fn("PrivateConnection.join")(function* (invitation: string) {
    if (links === null) {
      return yield* new PrivateConnectionJoinError(
        translatableMessage(msg("This app can't use Pixel Brite Link.")),
      );
    }
    const joined = yield* Effect.tryPromise({
      try: () => links.join(invitation),
      catch: (cause) =>
        new PrivateConnectionJoinError({
          ...translatableMessage(
            msg(
              "The machine didn't accept this code. A code works once, for a few minutes. Make a new one on the machine and check that it's online.",
            ),
          ),
          cause,
        }),
    });
    joining.add(joined.port);
    privatePorts.add(joined.port);
    return joined;
  });

  const remove = (port: number) =>
    Effect.promise(async () => {
      privatePorts.delete(port);
      await links?.remove(port);
    });

  /**
   * Pairs through `pairingUrl`. A private connection's link holds an invitation in place of an
   * address, so this device joins first and pairs at the port it gets.
   */
  const pair = <A, E, R>(
    pairingUrl: string,
    register: (pairingUrl: string) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | PrivateConnectionJoinError, R> => {
    const url = URL.parse(pairingUrl);
    if (url?.protocol !== PRIVATE_CONNECTION_PROTOCOL) return register(pairingUrl);
    return Effect.acquireUseRelease(
      join(url.host),
      ({ port, welcome }) =>
        register(`http://127.0.0.1:${port}/pair#token=${encodeURIComponent(welcome)}`).pipe(
          Effect.onError(() => remove(port)),
        ),
      ({ port }) => Effect.sync(() => joining.delete(port)),
    );
  };

  const removeUnused = Effect.fnUntraced(function* (
    entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
  ) {
    const used = new Set(
      [...entries.values()]
        .flatMap(connectionRoutes)
        .map(routeHttpBaseUrl)
        .filter(isPrivateAddress)
        .map((address) => Number(new URL(address!).port)),
    );
    for (const port of privatePorts) {
      if (!used.has(port) && !joining.has(port)) yield* remove(port);
    }
  });

  /** Ends a link once no saved route uses it. */
  const layerCleanup = Layer.effectDiscard(
    Effect.gen(function* () {
      const { entries } = yield* EnvironmentRegistry.EnvironmentRegistry;
      yield* SubscriptionRef.changes(entries).pipe(
        Stream.runForEach(removeUnused),
        Effect.forkScoped,
      );
    }),
  );

  const update = (invitation: string) => Effect.promise(async () => links?.update(invitation));

  return { isAvailable: links !== null, pair, update, layerCleanup };
};
