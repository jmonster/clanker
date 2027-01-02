import type { SharedSettings } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { readSharedItems, shareItem, subscribeSharedItems } from "../lib/sharedKeychain";
import {
  loadOrCreateAgentAwarenessDeviceId,
  loadPreferences,
  type Preferences,
} from "../persistence/imperative";
import { appAtomRegistry } from "../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../state/preferences";

const SERVICE = "Clanker App Settings";

/** The preferences that the user chose. The others are where they left off on this phone. */
const SETTINGS = [
  "androidNavigationStyle",
  "baseFontSize",
  "boringSidebarEnabled",
  "codeFontSize",
  "codeWordBreak",
  "composerEnterBehavior",
  "connectionTracesEnabled",
  "crashReportsEnabled",
  "darkThemeId",
  "dictationEnabled",
  "followUpBehavior",
  "fontId",
  "hiddenNavigationTabs",
  "issueSavedViews",
  "labsWarningAccepted",
  "language",
  "lightThemeId",
  "liveActivitiesEnabled",
  "markdownFontSize",
  "mathRenderingEnabled",
  "modelFavorites",
  "monoFontId",
  "navigationTabOrder",
  "notificationsOnlyWhenNeeded",
  "openThreadsAtLastUserMessage",
  "projectGroupingEnabled",
  "projectGroupingMode",
  "pullRequestActivityVisibility",
  "pullRequestHideTestFiles",
  "pullRequestHideViewedFiles",
  "pullRequestMergeMethod",
  "pullRequestSavedViews",
  "rawAudioEnabled",
  "readAloud",
  "resizeImageAttachments",
  "reviewDefaultSection",
  "streamingHapticsEnabled",
  "tapToDictate",
  "terminalFontSize",
  "themeId",
  "themeMode",
  "threadRowLayout",
  "threadRowLayoutSetAt",
  "threadSwipes",
  "toolCallVisibility",
  "usageLimitsShowUsed",
  "usageRingsEnabled",
  "useLastProjectForNewThreads",
  "workingShelfEnabled",
] as const satisfies ReadonlyArray<keyof Preferences>;

const names: ReadonlySet<string> = new Set(SETTINGS);

/** This phone's settings. The user's other phones have the same, and Macs those that they know. */
export const sharedSettings: SharedSettings.SharedSettingsStore = {
  copies: async () => ({
    device: await loadOrCreateAgentAwarenessDeviceId(),
    enabled: (await loadPreferences()).iCloudSync !== false,
    copies: await readSharedItems(SERVICE),
  }),
  share: (device, copy) => shareItem(SERVICE, device, copy),
  knows: (key) => names.has(key),
  current: async () => {
    const preferences = await loadPreferences();
    return Object.fromEntries(
      SETTINGS.map((key) => [key, preferences[key]] as const).filter(
        ([, value]) => value !== undefined,
      ),
    );
  },
  apply: async (changes) => {
    // The store checks each value, and leaves out what this version can't use.
    await runAtomCommand(appAtomRegistry, saveMobilePreferences, changes as Partial<Preferences>);
  },
  subscribe: (listener) => {
    const stops = [
      appAtomRegistry.subscribe(mobilePreferencesAtom, listener),
      subscribeSharedItems(SERVICE, listener),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  },
};
