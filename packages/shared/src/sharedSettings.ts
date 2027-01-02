import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const Changed = Schema.Struct({
  /** When it last changed, on whichever device. */
  at: Schema.Number,
  /** Absent when it went back to the default. */
  value: Schema.optionalKey(Schema.Unknown),
  /** What this device has instead, because it couldn't take the value. */
  here: Schema.optionalKey(Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) })),
});
type Changed = typeof Changed.Type;

/**
 * What one device knows of the settings that the user has changed. Each device writes its own copy
 * where the others read it, so that no device overwrites what another wrote.
 */
export const SharedSettings = Schema.Struct({
  device: Schema.String,
  settings: Schema.Record(Schema.String, Changed),
  /** The user let this device differ, and these are the settings from before. */
  detached: Schema.optionalKey(Schema.Literal(true)),
});
export type SharedSettings = typeof SharedSettings.Type;

const Json = Schema.fromJsonString(SharedSettings);
const decode = Schema.decodeUnknownOption(Json);
const encode = Schema.encodeEffect(Json);

type Values = Readonly<Record<string, unknown>>;

const changed = (at: number, value: unknown): Changed =>
  value === undefined ? { at } : { at, value };

/** Two devices can start with different values, both as old as can be. All pick the same one. */
const isNewer = (a: Changed, b: Changed) =>
  a.at === b.at ? (JSON.stringify(a.value) ?? "") > (JSON.stringify(b.value) ?? "") : a.at > b.at;

/** Brings one device's copy up to date, and says what the device has to change. */
function mergeSharedSettings(input: {
  readonly device: string;
  readonly copies: ReadonlyArray<SharedSettings>;
  /** The device's settings, without those that have their default. */
  readonly current: Values;
  /** Whether this version of the app on this device has the setting. */
  readonly knows: (key: string) => boolean;
  readonly now: number;
}): { readonly settings: Record<string, Changed>; readonly changes: Values } {
  const { current, knows, now } = input;
  const ownCopy = input.copies.find((copy) => copy.device === input.device);
  const own = ownCopy?.settings;
  // What changed while the device was let differ goes, unless it is the only device there is.
  const returning = ownCopy?.detached === true && input.copies.length > 1;
  const settings: Record<string, Changed> = {};
  const taken = new Set<string>();
  for (const key of new Set([...Object.keys(own ?? {}), ...Object.keys(current)])) {
    if (!knows(key)) continue;
    const saved = own?.[key];
    const value = current[key];
    if (saved !== undefined && Equal.equals((saved.here ?? saved).value, value)) {
      settings[key] = saved;
    } else if (returning) {
      settings[key] = changed(saved?.at ?? 0, saved?.value);
      taken.add(key);
    } else {
      // Had this version known the setting before, it would have what another device shares.
      const isNew =
        own === undefined ||
        (saved === undefined &&
          input.copies.some((copy) => copy !== ownCopy && Object.hasOwn(copy.settings, key)));
      settings[key] = changed(isNew ? 0 : Math.max(now, (saved?.at ?? 0) + 1), value);
    }
  }
  const theirs = new Map<string, Changed>();
  for (const copy of input.copies) {
    if (copy.device === input.device) continue;
    for (const [key, { at, value }] of Object.entries(copy.settings)) {
      const other = theirs.get(key);
      const setting = changed(at, value);
      if (knows(key) && (other === undefined || isNewer(setting, other))) theirs.set(key, setting);
    }
  }
  for (const [key, setting] of theirs) {
    const mine = settings[key];
    // A device that is new here takes what the others have.
    if (mine !== undefined && own !== undefined && !isNewer(setting, mine)) continue;
    settings[key] = setting;
    taken.add(key);
  }
  const changes: Record<string, unknown> = {};
  for (const key of taken) {
    const value = settings[key]?.value;
    if (!Equal.equals(value, current[key])) changes[key] = value;
  }
  return { settings, changes };
}

/** Gives this device the settings of the user's others, and the others this one's. */
export const syncSharedSettings = Effect.fn("syncSharedSettings")(function* <
  E1,
  E2,
  E3,
  E4,
>(input: {
  readonly device: string;
  /** Whether the user wants this device to have the same settings as the others. */
  readonly enabled: boolean;
  readonly read: Effect.Effect<ReadonlyArray<string>, E1>;
  readonly write: (copy: string) => Effect.Effect<void, E2>;
  readonly current: Effect.Effect<Values, E3>;
  readonly knows: (key: string) => boolean;
  /** Sets each of these. One without a value goes back to its default. */
  readonly apply: (changes: Values) => Effect.Effect<void, E4>;
}) {
  const copies = (yield* input.read).flatMap((text) => Option.toArray(decode(text)));
  const own = copies.find((copy) => copy.device === input.device);
  const write = (copy: SharedSettings) =>
    encode(copy).pipe(Effect.orDie, Effect.flatMap(input.write));
  if (!input.enabled) {
    if (own !== undefined && !own.detached) yield* write({ ...own, detached: true });
    return;
  }
  const { settings, changes } = mergeSharedSettings({
    device: input.device,
    copies,
    current: yield* input.current,
    knows: input.knows,
    now: yield* Clock.currentTimeMillis,
  });
  if (Object.keys(changes).length > 0) {
    yield* input.apply(changes);
    // A value that this device refused must not look like the user's own change next time.
    const after = yield* input.current;
    for (const key of Object.keys(changes)) {
      if (Equal.equals(after[key], changes[key])) continue;
      const { at, value } = settings[key]!;
      settings[key] = {
        ...changed(at, value),
        here: after[key] === undefined ? {} : { value: after[key] },
      };
    }
  }
  if (own === undefined || own.detached || !Equal.equals(own.settings, settings)) {
    yield* write({ device: input.device, settings });
  }
});
