import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** Calls the listener after each change, until the function it returns is called. */
export type Subscribe = (listener: () => void) => () => void;

/** Emits after each change. Changes that come together are one. */
export const changesOf = (subscribe: Subscribe) =>
  Stream.callback<void>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => subscribe(() => Queue.offerUnsafe(queue, undefined))),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    { bufferSize: 1, strategy: "sliding" },
  );
