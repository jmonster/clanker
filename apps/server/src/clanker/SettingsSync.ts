import {
  DEFAULT_PRIVATE_CONNECTION_RELAYS,
  PrivateConnectionSettings,
} from "@t3tools/contracts/privateConnection";
import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "@t3tools/contracts/settings";
import { KeybindingRule } from "@t3tools/contracts/keybindings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import { syncSharedSettings } from "@t3tools/shared/sharedSettings";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Keybindings from "../keybindings.ts";
import * as PrivateConnection from "../privateConnection/PrivateConnection.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as ClankerHelper from "./ClankerHelper.ts";

type Values = Readonly<Record<string, unknown>>;

/** What tells this Mac from the others, its folders and projects, and what it has migrated. */
const LOCAL = new Set([
  "addProjectBaseDirectory",
  "codexMcpToolApprovals",
  "environmentIcon",
  "environmentName",
  "iCloudSync",
  "previousWorktreesDirectories",
  "projectAgentBrowserAccessOverrides",
  "projectAutoPullOverrides",
  "projectScriptOverrides",
  "projectSettingsFolded",
  "projectSettingsOverrides",
  "providerDisplayNamesMigrated",
  "worktreesDirectory",
]);

const LINK = "pixelBriteLink.";
const KEYBINDING = "keybinding:";

const encodeSettings = Schema.encodeEffect(ServerSettings);
const decodeSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeLink = Schema.decodeUnknownEffect(PrivateConnectionSettings);
const decodeRules = Schema.decodeUnknownEffect(Schema.Array(KeybindingRule));
const KeybindingsFile = Schema.Array(Schema.Record(Schema.String, Schema.Unknown));
const decodeKeybindingsFile = Schema.decodeUnknownEffect(fromLenientJson(KeybindingsFile));
const encodeKeybindingsFile = Schema.encodeEffect(fromJsonStringPretty(KeybindingsFile));

const DEFAULTS: Values = Schema.encodeSync(ServerSettings)(DEFAULT_SERVER_SETTINGS);
const LINK_DEFAULTS: Values = {
  [`${LINK}enabled`]: false,
  [`${LINK}relays`]: DEFAULT_PRIVATE_CONNECTION_RELAYS,
  [`${LINK}relayTraffic`]: true,
  [`${LINK}approval`]: false,
};

const without = (values: Values, omit: (key: string) => boolean): Values =>
  Object.fromEntries(Object.entries(values).filter(([key]) => !omit(key)));

/** A secret that is written out needs no note that its value is kept elsewhere. */
const withSecretsWritten = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withSecretsWritten);
  if (!Predicate.isObject(value)) return value;
  const written = typeof value.value === "string" && value.value !== "";
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !written || (key !== "valueRedacted" && key !== "storedAs"))
      .map(([key, entry]) => [key, withSecretsWritten(entry)]),
  );
};

const linkSettingsOf = ({
  enabled,
  relays,
  relayTraffic,
  approval = false,
}: PrivateConnectionSettings) => ({ enabled, relays, relayTraffic, approval });

const isPath = (key: string) => key.endsWith("Path");

/** Each agent with a changed `config`, given its ID and the config. */
const mapConfigs = (instances: unknown, map: (id: string, config: Values) => Values) =>
  Predicate.isObject(instances)
    ? Object.fromEntries(
        Object.entries(instances).map(([id, instance]) => [
          id,
          Predicate.isObject(instance)
            ? {
                ...instance,
                config: map(id, Predicate.isObject(instance.config) ? instance.config : {}),
              }
            : instance,
        ]),
      )
    : instances;

const byCommand = (rules: ReadonlyArray<Values>) => {
  const commands = new Map<string, Array<Values>>();
  for (const rule of rules) {
    const command = String(rule.command);
    commands.set(command, [...(commands.get(command) ?? []), rule]);
  }
  return commands;
};
const DEFAULT_RULES = byCommand(DEFAULT_KEYBINDINGS);

const make = Effect.gen(function* () {
  const helper = yield* ClankerHelper.ClankerHelper;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const { saved: store } = settings;
  if (helper === null || store === undefined) return;
  const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const keybindings = yield* Keybindings.Keybindings;
  const link = yield* PrivateConnection.PrivateConnection;
  const device = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;

  const saved = store.get.pipe(
    Effect.flatMap((value) => encodeSettings(value)),
    Effect.map((value) => withSecretsWritten(value) as Values),
  );
  const rules = fileSystem
    .readFileString(keybindingsConfigPath)
    .pipe(Effect.flatMap((text) => decodeKeybindingsFile(text)));
  const linkSettings = link.state.pipe(
    Stream.runHead,
    Effect.map(Option.getOrThrow),
    Effect.map(linkSettingsOf),
  );

  const current = Effect.gen(function* () {
    const values = yield* saved;
    const shared: Record<string, unknown> = {
      ...without(values, (key) => LOCAL.has(key)),
      providerInstances: mapConfigs(values.providerInstances, (_, config) =>
        without(config, isPath),
      ),
    };
    for (const [key, value] of Object.entries(yield* linkSettings)) shared[LINK + key] = value;
    const commands = byCommand(yield* rules);
    for (const command of new Set([...DEFAULT_RULES.keys(), ...commands.keys()])) {
      shared[KEYBINDING + command] = commands.get(command) ?? [];
    }
    return without(shared, (key) =>
      Equal.equals(
        shared[key],
        key.startsWith(KEYBINDING)
          ? (DEFAULT_RULES.get(key.slice(KEYBINDING.length)) ?? [])
          : { ...DEFAULTS, ...LINK_DEFAULTS }[key],
      ),
    );
  });

  const applySetting = Effect.fnUntraced(function* (key: string, value: unknown) {
    const values = yield* saved;
    const here = values.providerInstances;
    const next = yield* decodeSettings({
      ...without(values, (other) => other === key),
      ...(value === undefined
        ? {}
        : {
            [key]:
              key === "providerInstances"
                ? mapConfigs(value, (id, config) => {
                    const own = Predicate.isObject(here) ? here[id] : undefined;
                    return {
                      ...config,
                      ...(Predicate.isObject(own) && Predicate.isObject(own.config)
                        ? without(own.config, (name) => !isPath(name))
                        : {}),
                    };
                  })
                : value,
          }),
    });
    yield* store.replace({ [key]: next[key as keyof ServerSettings] });
  });

  const applyKeybinding = Effect.fnUntraced(function* (command: string, value: unknown) {
    const replacement = yield* decodeRules(value ?? DEFAULT_RULES.get(command) ?? []);
    const before = yield* rules;
    const first = before.findIndex((rule) => rule.command === command);
    const others = before.filter((rule) => rule.command !== command);
    const at = first === -1 ? others.length : first;
    const contents = yield* encodeKeybindingsFile([
      ...others.slice(0, at),
      ...replacement,
      ...others.slice(at),
    ]);
    // The server follows changes to this file.
    yield* writeFileStringAtomically({
      filePath: keybindingsConfigPath,
      contents: `${contents}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  });

  const applyLink = Effect.fnUntraced(function* (changes: Values) {
    const next: Record<string, unknown> = { ...(yield* linkSettings) };
    for (const [key, value] of Object.entries(changes)) {
      next[key.slice(LINK.length)] = value ?? LINK_DEFAULTS[key];
    }
    yield* link.configure(yield* decodeLink(next));
  });

  /** One that this Mac refuses leaves the others. */
  const attempt = <E, R>(setting: string, effect: Effect.Effect<void, E, R>) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not take a setting from another device", { setting, cause }),
      ),
    );

  const sync = Effect.gen(function* () {
    const { iCloudSync } = yield* store.get;
    yield* syncSharedSettings({
      enabled: iCloudSync,
      device,
      read: helper.settings,
      write: (copy) => helper.shareSettings(device, copy),
      current,
      knows: (key) =>
        key.startsWith(KEYBINDING) ||
        Object.hasOwn(LINK_DEFAULTS, key) ||
        (Object.hasOwn(ServerSettings.fields, key) && !LOCAL.has(key)),
      apply: Effect.fnUntraced(function* (changes) {
        const linkChanges = without(changes, (key) => !key.startsWith(LINK));
        for (const [key, value] of Object.entries(changes)) {
          if (key.startsWith(LINK)) continue;
          yield* key.startsWith(KEYBINDING)
            ? attempt(key, applyKeybinding(key.slice(KEYBINDING.length), value))
            : attempt(key, applySetting(key, value));
        }
        if (Object.keys(linkChanges).length > 0) yield* attempt(LINK, applyLink(linkChanges));
      }),
    });
  });

  yield* Effect.all([settings.ready, keybindings.ready]).pipe(
    Effect.andThen(
      Stream.mergeAll(
        [
          helper.settingsChanges,
          settings.streamChanges,
          keybindings.streamChanges,
          link.state.pipe(Stream.map(linkSettingsOf), Stream.changesWith(Equal.equals)),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.runForEach(() =>
          sync.pipe(
            Effect.catch((cause) => Effect.logWarning("Could not sync the settings", { cause })),
          ),
        ),
      ),
    ),
    Effect.forkScoped,
  );
});

/** Keeps this Mac's settings the same as those of the user's other Macs, through iCloud Keychain. */
export const layer = Layer.effectDiscard(make).pipe(Layer.provide(ClankerHelper.layer));
