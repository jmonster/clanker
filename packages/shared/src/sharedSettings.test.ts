import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { syncSharedSettings } from "./sharedSettings.ts";

/** A place that devices share, each with its settings and those that it can't take. */
const makeDevices = () => {
  const copies = new Map<string, string>();
  return (device: string) => {
    const has: Record<string, unknown> = {};
    const refused = new Set<string>();
    const set = (key: string, value: unknown) => {
      if (value === undefined) delete has[key];
      else has[key] = value;
    };
    const syncFrom = (shared: ReadonlyArray<string>, enabled = true) =>
      TestClock.adjust("1 second").pipe(
        Effect.andThen(
          syncSharedSettings({
            device,
            enabled,
            read: Effect.succeed(shared),
            write: (copy) => Effect.sync(() => copies.set(device, copy)),
            current: Effect.sync(() => ({ ...has })),
            knows: (key) => key !== `unknown to ${device}`,
            apply: (changes) =>
              Effect.sync(() => {
                for (const [key, value] of Object.entries(changes)) {
                  if (!refused.has(key)) set(key, value);
                }
              }),
          }),
        ),
      );
    return {
      has,
      refused,
      set,
      syncFrom,
      sync: Effect.suspend(() => syncFrom([...copies.values()])),
      syncDetached: Effect.suspend(() => syncFrom([...copies.values()], false)),
    };
  };
};

it.effect("a device that was off takes later changes and keeps its own of other settings", () =>
  Effect.gen(function* () {
    const add = makeDevices();
    const [studio, laptop] = [add("studio"), add("laptop")];
    studio.set("theme", "dark");
    studio.set("width", "wide");
    yield* studio.sync;
    laptop.set("theme", "light");
    laptop.set("font", "mono");
    yield* laptop.sync;
    yield* studio.sync;
    // The laptop is new here, so it takes what is there, and adds what isn't.
    expect(laptop.has).toEqual({ theme: "dark", width: "wide", font: "mono" });
    expect(studio.has).toEqual(laptop.has);

    // The laptop is off while the studio changes one setting and resets another.
    studio.set("theme", "blue");
    studio.set("width", undefined);
    yield* studio.sync;
    laptop.set("font", "serif");
    yield* laptop.sync;
    yield* studio.sync;
    expect(laptop.has).toEqual({ theme: "blue", font: "serif" });
    expect(studio.has).toEqual(laptop.has);
  }),
);

it.effect("a value that one device can't take stays with the others", () =>
  Effect.gen(function* () {
    const add = makeDevices();
    const [studio, laptop] = [add("studio"), add("laptop")];
    yield* studio.sync;
    yield* laptop.sync;
    laptop.refused.add("agent");
    studio.set("agent", "new");
    studio.set("unknown to laptop", true);
    for (let round = 0; round < 3; round++) {
      yield* studio.sync;
      yield* laptop.sync;
    }
    expect(studio.has).toEqual({ agent: "new", "unknown to laptop": true });
    expect(laptop.has).toEqual({});

    laptop.set("agent", "own choice");
    yield* laptop.sync;
    yield* studio.sync;
    expect(studio.has.agent).toBe("own choice");
  }),
);

it.effect("devices that start at the same time with different values agree on one", () =>
  Effect.gen(function* () {
    const add = makeDevices();
    const [studio, laptop] = [add("studio"), add("laptop")];
    studio.set("theme", "dark");
    laptop.set("theme", "light");
    yield* studio.syncFrom([]);
    yield* laptop.syncFrom([]);
    yield* studio.sync;
    yield* laptop.sync;
    yield* studio.sync;
    expect(studio.has).toEqual(laptop.has);
  }),
);

it.effect("a device that was let differ takes the others' settings when it returns", () =>
  Effect.gen(function* () {
    const add = makeDevices();
    const [studio, laptop] = [add("studio"), add("laptop")];
    studio.set("theme", "dark");
    yield* studio.sync;
    yield* laptop.sync;

    yield* laptop.syncDetached;
    laptop.set("theme", "light");
    laptop.set("font", "mono");
    studio.set("width", "wide");
    yield* studio.sync;
    yield* laptop.syncDetached;
    yield* studio.sync;
    expect(laptop.has).toEqual({ theme: "light", font: "mono" });
    expect(studio.has).toEqual({ theme: "dark", width: "wide" });

    yield* laptop.sync;
    yield* studio.sync;
    expect(laptop.has).toEqual({ theme: "dark", width: "wide" });
    expect(studio.has).toEqual(laptop.has);

    // It shares its changes again.
    laptop.set("font", "serif");
    yield* laptop.sync;
    yield* studio.sync;
    expect(studio.has.font).toBe("serif");
  }),
);

it.effect("a device without others keeps what it changed while it was let differ", () =>
  Effect.gen(function* () {
    const studio = makeDevices()("studio");
    yield* studio.sync;
    yield* studio.syncDetached;
    studio.set("theme", "dark");
    yield* studio.sync;
    expect(studio.has).toEqual({ theme: "dark" });
  }),
);
