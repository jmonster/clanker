import { syncSharedSettings } from "@t3tools/shared/sharedSettings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { changesOf, type Subscribe } from "./subscription.ts";

type Values = Readonly<Record<string, unknown>>;

/** The settings that an app keeps on its own device, and the user's other devices' copies. */
export interface SharedSettingsStore {
  readonly copies: () => Promise<{
    readonly device: string;
    /** Whether the user wants this device to have the same settings as the others. */
    readonly enabled: boolean;
    readonly copies: ReadonlyArray<string>;
  } | null>;
  readonly share: (device: string, copy: string) => Promise<void>;
  /** Those that don't have their default, as JSON. */
  readonly current: () => Promise<Values>;
  readonly knows: (key: string) => boolean;
  readonly apply: (changes: Values) => Promise<void>;
  /** To the settings here, and to the copies that iCloud brings. */
  readonly subscribe: Subscribe;
}

class SharedSettingsError extends Schema.TaggedError<SharedSettingsError>()("SharedSettingsError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "This device's settings could not be read or changed.";
  }
}

const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new SharedSettingsError({ cause }) });

const run = Effect.fnUntraced(function* (store: SharedSettingsStore) {
  const sync = Effect.gen(function* () {
    const shared = yield* attempt(() => store.copies());
    if (shared === null) return;
    yield* syncSharedSettings({
      device: shared.device,
      enabled: shared.enabled,
      read: Effect.succeed(shared.copies),
      write: (copy) => attempt(() => store.share(shared.device, copy)),
      current: attempt(() => store.current()),
      knows: store.knows,
      apply: (changes) => attempt(() => store.apply(changes)),
    });
  });
  yield* changesOf(store.subscribe).pipe(
    Stream.merge(Stream.make(undefined)),
    Stream.runForEach(() =>
      sync.pipe(
        Effect.catch((cause) => Effect.logWarning("Could not sync the settings", { cause })),
      ),
    ),
  );
});

/**
 * Keeps this device's settings the same as those of the user's others. An app's settings can need
 * its connections in turn, so `load` gets the store once the app has started.
 */
export const layer = (load: () => Promise<SharedSettingsStore>) =>
  Layer.effectDiscard(
    attempt(load).pipe(
      Effect.flatMap(run),
      Effect.catch((cause) => Effect.logWarning("Could not start the settings sync", { cause })),
      Effect.forkScoped,
    ),
  );
