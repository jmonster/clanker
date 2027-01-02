import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PRIVATE_CONNECTION_PROTOCOL,
  PrivateConnectionPass,
} from "@t3tools/contracts/privateConnection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Persistence from "../platform/persistence.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import type * as PrivateConnection from "./privateConnection.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRouteKind, connectionRoutes } from "./routes.ts";
import { changesOf, type Subscribe } from "./subscription.ts";
import * as Wakeups from "./wakeups.ts";

const decodePass = Schema.decodeUnknownOption(Schema.fromJsonString(PrivateConnectionPass));

/**
 * Connects this device to each of the user's Macs whose pass is in iCloud Keychain. A Mac that the
 * user removed here stays removed.
 */
export const layer = (
  connection: ReturnType<typeof PrivateConnection.make>,
  passes: {
    readonly read: () => Promise<ReadonlyArray<string>>;
    readonly subscribe: Subscribe;
  },
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (!connection.isAvailable) return;
      const { entries } = yield* EnvironmentRegistry.EnvironmentRegistry;
      const storage = yield* Persistence.ConnectionTargetStore;
      const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
      const wakeups = yield* Wakeups.ConnectionWakeups;
      // They let this device in, and pairing failed. Each more try would add a device to their list.
      const unpaired = new Set<EnvironmentId>();

      /** Whether the Mac answered, or needn't. */
      const connect = Effect.fnUntraced(function* (text: string) {
        const pass = Option.getOrNull(decodePass(text));
        if (pass === null || unpaired.has(pass.environmentId)) return true;
        if ((yield* storage.listRemoved).includes(pass.environmentId)) return true;
        const saved = (yield* SubscriptionRef.get(entries)).get(pass.environmentId);
        if (
          saved !== undefined &&
          connectionRoutes(saved).some((route) => connectionRouteKind(route) === "private")
        ) {
          // Its relays may have changed while this device couldn't reach it to hear of that.
          yield* connection.update(pass.invitation);
          return true;
        }
        return yield* connection
          .pair(`${PRIVATE_CONNECTION_PROTOCOL}//${pass.invitation}`, (pairingUrl) =>
            onboarding
              .registerPairing({ pairingUrl, expectedEnvironmentId: pass.environmentId })
              .pipe(
                // The Mac let this device in, but the first request can be too slow, or end when
                // the app goes to the background. The code still works for a few minutes.
                Effect.retry({
                  schedule: Schedule.spaced("2 seconds"),
                  times: 20,
                  while: (error) => error._tag === "ConnectionTransientError",
                }),
              ),
          )
          .pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.sync(() => {
                if (error._tag === "PrivateConnectionJoinError") return false;
                unpaired.add(pass.environmentId);
                return true;
              }),
            ),
          );
      });

      let answered = true;
      const connectAll = Effect.promise(() => passes.read().catch(() => [])).pipe(
        Effect.flatMap((all) =>
          Effect.forEach(all, (text) => connect(text).pipe(Effect.orElseSucceed(() => true)), {
            concurrency: "unbounded",
          }),
        ),
        Effect.tap((answers) =>
          Effect.sync(() => {
            answered = answers.every(Boolean);
          }),
        ),
        // The user waits for the first Mac, which may still be waking up.
        Effect.repeat({
          schedule: Schedule.spaced("5 seconds"),
          while: () =>
            Effect.map(SubscriptionRef.get(entries), (saved) => !answered && saved.size === 0),
        }),
      );
      yield* changesOf(passes.subscribe).pipe(
        Stream.merge(Stream.make(undefined)),
        Stream.merge(
          wakeups.changes.pipe(
            Stream.filter((reason) => !answered && Wakeups.resetsRetryBackoff(reason)),
          ),
        ),
        // A Mac that sleeps takes a while to give up on, and one look afterwards is enough.
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.runForEach(() => connectAll),
        Effect.forkScoped,
      );
    }),
  );
