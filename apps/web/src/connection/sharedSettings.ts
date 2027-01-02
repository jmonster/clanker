import type { SharedSettings } from "@t3tools/client-runtime/connection";
import { ClientSettingsSchema, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { MOBILE_DEFAULT_THEME_ID } from "@t3tools/shared/themePalettes";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import {
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
  subscribeClientSettings,
} from "../hooks/useSettings";
import {
  readAppearanceModePreference,
  readThemeHalvesRaw,
  subscribe as subscribeTheme,
} from "../hooks/useTheme";
import {
  subscribeToCustomThemes,
  CUSTOM_THEMES_STORAGE_KEY,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_FOLLOW_SYSTEM_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
} from "../themePalette";

/** What belongs to this Mac: its microphones and permissions, and browser data that stays on it. */
const LOCAL = new Set([
  "browserDefaultProfileId",
  "browserProfiles",
  "onboardingCompletedAt",
  "snapShotEnabled",
  "voiceMicrophone",
  "voiceMicrophones",
]);

const THEME_STORAGE_KEY = "t3code:theme";

/** The theme isn't among the settings, but in storage of its own. Phones have these names for it. */
const THEME_KEYS: ReadonlyArray<string> = ["lightThemeId", "darkThemeId", "themeMode"];

const encode = Schema.encodeSync(ClientSettingsSchema);
const decode = Schema.decodeUnknownSync(ClientSettingsSchema);
const DEFAULTS: Readonly<Record<string, unknown>> = encode(DEFAULT_CLIENT_SETTINGS);

const isSetting = (key: string) => Object.hasOwn(ClientSettingsSchema.fields, key);

const store = (values: Readonly<Record<string, string | null>>) => {
  const events = Object.entries(values).map(([key, newValue]) => {
    const oldValue = localStorage.getItem(key);
    if (newValue === null) localStorage.removeItem(key);
    else localStorage.setItem(key, newValue);
    return new StorageEvent("storage", { key, oldValue, newValue, storageArea: localStorage });
  });
  // The app follows changes that another tab makes, and this is one more.
  for (const event of events) window.dispatchEvent(event);
};

/** This Mac has one theme for both appearances, or a mix of two over it. */
const readTheme = () => {
  const theme = localStorage.getItem(THEME_STORAGE_KEY) ?? "system";
  const themeId =
    theme === "system" || theme === "light" || theme === "dark" ? MOBILE_DEFAULT_THEME_ID : theme;
  const { light = themeId, dark = themeId } = readThemeHalvesRaw();
  return { lightThemeId: light, darkThemeId: dark, themeMode: readAppearanceModePreference(theme) };
};

const writeTheme = (changes: Readonly<Record<string, unknown>>) => {
  const text = (key: string, otherwise: string) =>
    typeof changes[key] === "string" ? changes[key] : otherwise;
  const light = text("lightThemeId", MOBILE_DEFAULT_THEME_ID);
  const dark = text("darkThemeId", MOBILE_DEFAULT_THEME_ID);
  // The standard theme has no ID on a Mac.
  const isStandard = (themeId: string) => themeId === MOBILE_DEFAULT_THEME_ID;
  store({
    [THEME_STORAGE_KEY]: light !== dark || isStandard(light) ? "system" : light,
    [THEME_HALVES_STORAGE_KEY]:
      light === dark
        ? null
        : JSON.stringify({
            ...(isStandard(light) ? {} : { light }),
            ...(isStandard(dark) ? {} : { dark }),
          }),
    [THEME_APPEARANCE_MODE_STORAGE_KEY]: text("themeMode", "system"),
    [THEME_FOLLOW_SYSTEM_STORAGE_KEY]: null,
  });
};

/** This window's settings. The user's other Macs have the same, and phones those that they know. */
export const sharedSettings: SharedSettings.SharedSettingsStore = {
  copies: async () => (await window.desktopBridge?.getSharedSettings?.()) ?? null,
  share: async (_device, copy) => window.desktopBridge?.shareSettings?.(copy),
  knows: (key) =>
    (isSetting(key) && !LOCAL.has(key)) ||
    THEME_KEYS.includes(key) ||
    key === CUSTOM_THEMES_STORAGE_KEY,
  current: async () => {
    await ensureClientSettingsHydrated();
    const settings = Object.entries(encode(getClientSettings())).filter(
      ([key, value]) => !LOCAL.has(key) && !Equal.equals(value, DEFAULTS[key]),
    );
    const themes = localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY);
    return {
      ...Object.fromEntries(settings),
      ...readTheme(),
      ...(themes === null ? {} : { [CUSTOM_THEMES_STORAGE_KEY]: themes }),
    };
  },
  apply: async (changes) => {
    if (CUSTOM_THEMES_STORAGE_KEY in changes) {
      const themes = changes[CUSTOM_THEMES_STORAGE_KEY];
      store({ [CUSTOM_THEMES_STORAGE_KEY]: typeof themes === "string" ? themes : null });
    }
    if (THEME_KEYS.some((key) => key in changes)) writeTheme({ ...readTheme(), ...changes });
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(changes)) {
      if (!isSetting(key)) continue;
      try {
        const settings: Readonly<Record<string, unknown>> = decode(
          value === undefined ? {} : { [key]: value },
        );
        patch[key] = settings[key];
      } catch {
        // Another version's value. This Mac keeps its own.
      }
    }
    if (Object.keys(patch).length > 0) await persistClientSettingsPatch(patch);
  },
  subscribe: (listener) => {
    const stops = [
      subscribeClientSettings(listener),
      subscribeTheme(listener),
      subscribeToCustomThemes(listener),
      // The Mac's own copy has the switch for iCloud.
      window.desktopBridge?.onSharedItemsChange?.((kind) => {
        if (kind !== "Clanker Pass") listener();
      }),
    ];
    return () => {
      for (const stop of stops) stop?.();
    };
  },
};
