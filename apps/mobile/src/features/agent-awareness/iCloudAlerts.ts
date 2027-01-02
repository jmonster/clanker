import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { agentActivityCard, agentActivityCardKey } from "@t3tools/shared/agentActivityCard";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Notifications from "expo-notifications";
import { getMessages, msg } from "gt-react-native";

import { environmentCatalog } from "../../connection/catalog";
import { isAppActive, subscribeAppState } from "../../lib/appState";
import { shareItem, usesICloud } from "../../lib/sharedKeychain";
import { loadOrCreateAgentAwarenessDeviceId } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import {
  AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
  agentActivityText,
} from "../../widgets/agentActivityWidgetTimeline";
import { publishAgentActivityWidget } from "../../widgets/publishAgentActivityWidget";
import { checkWidgetInstalled } from "../../widgets/subscriptionUsageWidgetPresence";
import { machineCard } from "./machineCard";

/** One of the user's Macs, and what its agents do now. */
interface Machine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly states: ReadonlyArray<RelayAgentActivityState>;
}

interface Alerts {
  readonly token: string;
  readonly onlyWhenNeeded: boolean;
}

const SETTLED_MS = 3_000;
const STALE_AFTER_MS = AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS;

const scheme = "clanker";
const title = "Clanker";

function readMachines(): ReadonlyArray<Machine> {
  const byMachine = new Map<EnvironmentId, RelayAgentActivityState[]>();
  for (const shell of appAtomRegistry.get(environmentThreadShells.visibleThreadShellsAtom)) {
    const { environmentId, projectId, source: thread } = shell;
    const project = appAtomRegistry.get(
      environmentProjects.projectAtom({ environmentId, projectId }),
    );
    if (!project) continue;
    const state = projectThreadAwarenessV2({
      environmentId,
      project,
      thread,
      pendingSubagentRequest: shell.pendingSubagentRequest
        ? {
            requestId: shell.id,
            updatedAt: thread.updatedAt,
            waitsForInput: shell.pendingSubagentRequest === "user_input",
          }
        : null,
    });
    if (!state) continue;
    const states = byMachine.get(environmentId);
    if (states) states.push(state);
    else byMachine.set(environmentId, [state]);
  }
  return [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries].map(
    ([environmentId, entry]) => ({
      environmentId,
      label: entry.target.label,
      states: byMachine.get(environmentId) ?? [],
    }),
  );
}

/** Null until the preferences are loaded. */
const preferenceAtom = (key: "notificationsOnlyWhenNeeded" | "liveActivitiesEnabled") =>
  Atom.make((get) => {
    const preferences = get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(preferences)
      ? (preferences.value[key] ?? key === "liveActivitiesEnabled")
      : null;
  });
export const onlyWhenNeededAtom = preferenceAtom("notificationsOnlyWhenNeeded");
export const cardsEnabledAtom = preferenceAtom("liveActivitiesEnabled");

/** Whether the Macs can alert this phone. Null until this run of the app knows. */
export const alertsReadyAtom = Atom.make<boolean | null>(null).pipe(Atom.keepAlive);

/** Undefined until this run of the app knows, so the item it left behind stays as it is. */
let alerts: Alerts | null | undefined;
let pushToken: string | null = null;
const observed = new Set<string>();
let registered = new Set<string>();
const starting = new Set<string>();

const logFailure = (error: unknown) => {
  if (__DEV__) console.warn("[icloud-alerts]", error);
};

const share = async () => {
  if (alerts === undefined) return;
  const cards: Record<string, string> = {};
  const shared = new Set<string>();
  for (const environmentId of appAtomRegistry
    .get(environmentCatalog.catalogValueAtom)
    .entries.keys()) {
    const card = machineCard(environmentId)?.getInstances()[0];
    if (card === undefined) continue;
    if (!observed.has(card.getId())) {
      observed.add(card.getId());
      // A new card gets its token later, and iOS may replace it.
      card.addPushTokenListener(() => void shareRegistration().catch(logFailure));
    }
    const token = await card.getPushToken();
    if (token) {
      cards[environmentId] = token;
      shared.add(card.getId());
    }
  }
  await shareItem(
    "Clanker Phone",
    await loadOrCreateAgentAwarenessDeviceId(),
    JSON.stringify({ alerts, cards }),
  );
  registered = shared;
};

let sharing = Promise.resolve();

/** Tells the user's Macs, through iCloud Keychain, where to send alerts, and each its own card. */
const shareRegistration = () => {
  // One at a time, so that the newest is also the last.
  sharing = sharing.catch(() => {}).then(share);
  return sharing;
};

const readAlerts = async (): Promise<Alerts | null | undefined> => {
  if (!(await Notifications.getPermissionsAsync()).granted) return null;
  // Alerts still work after a lookup that failed for the moment.
  const found = await Notifications.getDevicePushTokenAsync().catch(() => null);
  if (typeof found?.data === "string" && found.data) pushToken = found.data;
  const onlyWhenNeeded = appAtomRegistry.get(onlyWhenNeededAtom);
  return pushToken === null || onlyWhenNeeded === null
    ? undefined
    : { token: pushToken, onlyWhenNeeded };
};

export const refreshAlerts = async () => {
  try {
    const next = await readAlerts();
    if (next === undefined) return;
    alerts = next;
    await shareRegistration();
    appAtomRegistry.set(alertsReadyAtom, next !== null);
  } catch (error) {
    logFailure(error);
  }
};

/** Start the card here. Once registered, the Mac updates and ends it, even with the app open. */
const refreshCards = async (machines: ReadonlyArray<Machine>) => {
  const enabled = appAtomRegistry.get(cardsEnabledAtom);
  if (enabled === null) return;
  let changed = false;
  for (const { environmentId, label, states } of machines) {
    const summary = enabled ? agentActivityCard(states, Date.now()) : null;
    if (enabled && !summary?.activeCount) continue;
    const cards = machineCard(environmentId);
    if (cards === null) return;
    const [card, ...extra] = cards.getInstances();
    for (const other of extra) await other.end("immediate");
    if (!enabled) {
      if (card) {
        await card.end("immediate");
        changed = true;
      }
      continue;
    }
    if (!summary || (card && !starting.delete(card.getId()) && registered.has(card.getId())))
      continue;
    const text = agentActivityText(
      Math.max(summary.activeCount, summary.activities.length),
      await getMessages(),
    );
    const props = { ...summary, scheme, machine: label, text };
    const staleDate = new Date(Date.now() + STALE_AFTER_MS);
    if (!card) {
      cards.start(props, undefined, staleDate);
      changed = true;
    } else {
      await card.update(props, staleDate);
    }
  }
  if (changed) await shareRegistration();
};

/** Shows a card for work that the user just sent, before its Mac tells about it. */
export const armCard = async (input: {
  readonly environmentId: EnvironmentId;
  readonly threadTitle: string;
  readonly projectTitle: string;
}) => {
  try {
    const cards = machineCard(input.environmentId);
    const machine = appAtomRegistry
      .get(environmentCatalog.catalogValueAtom)
      .entries.get(input.environmentId);
    if (!appAtomRegistry.get(cardsEnabledAtom) || cards === null || machine === undefined) return;
    if (cards.getInstances().length > 0) return;
    const m = await getMessages();
    const updatedAt = new Date().toISOString();
    const card = cards.start(
      {
        scheme,
        title,
        machine: machine.target.label,
        subtitle: m(msg("Agent work in progress")),
        text: agentActivityText(1, m),
        activeCount: 1,
        updatedAt,
        activities: [
          {
            environmentId: input.environmentId,
            threadId: "",
            projectTitle: input.projectTitle,
            threadTitle: input.threadTitle,
            modelTitle: "",
            phase: "starting",
            status: m(msg({ context: "agent status" })`Connecting`),
            updatedAt,
            deepLink: "/",
          },
        ],
      },
      undefined,
      new Date(Date.now() + STALE_AFTER_MS),
    );
    starting.add(card.getId());
    await shareRegistration();
  } catch (error) {
    logFailure(error);
  }
};

/**
 * The phone's push tokens go to the user's Macs through iCloud Keychain, and the phone reads what
 * its agents do from the Macs themselves. No account or relay takes part.
 */
export function installICloudAlerts(): () => void {
  if (!usesICloud()) return () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let renewal: ReturnType<typeof setTimeout> | null = null;
  let stopMachines: (() => void) | undefined;
  let installed = Promise.resolve(false);
  let lastWidget: string | undefined;
  const refresh = async () => {
    const hasWidget = await installed;
    if (!stopMachines) return;
    const machines = readMachines();
    await refreshCards(machines).catch(logFailure);
    if (!hasWidget || !stopMachines) return;
    const aggregate = agentActivityCard(
      machines.flatMap(({ states }) => states),
      Date.now(),
    );
    const key = agentActivityCardKey(aggregate);
    if (lastWidget === key) return;
    await publishAgentActivityWidget({ kind: "snapshot", aggregate });
    lastWidget = key;
    if (renewal !== null) clearTimeout(renewal);
    if (aggregate?.activeCount && isAppActive()) {
      renewal = setTimeout(() => {
        lastWidget = undefined;
        settle();
      }, STALE_AFTER_MS / 2);
    }
  };
  const settle = () => {
    if (!stopMachines) return;
    timer ??= setTimeout(() => {
      timer = null;
      void refresh().catch(logFailure);
    }, SETTLED_MS);
  };
  const pause = () => {
    stopMachines?.();
    stopMachines = undefined;
    if (timer !== null) clearTimeout(timer);
    if (renewal !== null) clearTimeout(renewal);
    timer = renewal = null;
    lastWidget = undefined;
  };
  const onAppState = () => {
    if (!isAppActive()) return pause();
    if (stopMachines) return;
    installed = checkWidgetInstalled("AgentActivity");
    stopMachines = appAtomRegistry.subscribe(environmentThreadShells.quietThreadShellsAtom, settle);
    void refreshAlerts();
    settle();
  };
  const rotation = Notifications.addPushTokenListener(({ data }) => {
    // Asking for the token brings it here as well.
    if (data !== pushToken) void refreshAlerts();
  });
  const disposers = [
    appAtomRegistry.subscribe(cardsEnabledAtom, settle),
    appAtomRegistry.subscribe(onlyWhenNeededAtom, () => void refreshAlerts()),
    subscribeAppState(onAppState),
    () => rotation.remove(),
  ];
  onAppState();
  return () => {
    for (const dispose of disposers) dispose();
    pause();
  };
}
