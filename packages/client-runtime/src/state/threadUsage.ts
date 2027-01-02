import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  planUsageWindows,
  remainingPercent,
  windowLimitsModel,
  hubRoutes,
  instanceHubs,
  sortUsageWindows,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
} from "./contextWindow.ts";
import type { EnvironmentThreadShell, ThreadStructure } from "./models.ts";
import { compactQuotas } from "./usageDisplay.ts";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits: own };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}

/** Null until the provider has reported how much of the context this chat takes. */
export function chatContext(
  projection: ThreadStructure | null | undefined,
  items: Parameters<typeof deriveLatestContextWindowSnapshot>[0],
) {
  if (!projection) return null;
  const active = projection.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const live = latestProviderTurnTokenUsage(keptProviderTurns(projection), projection, active);
  return deriveLatestContextWindowSnapshot(items, live, active);
}

export function chatQuotas(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
) {
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const driver = providers.find((provider) => provider.instanceId === providerInstanceId)?.driver;
  const own =
    resolved?.kind === "instance" && !limitsNotice(resolved.limits)
      ? planUsageWindows(driver, resolved.limits.windows)
      : [];
  const windows: readonly ServerProviderUsageWindow[] = [
    ...own,
    ...resolveThreadHttpQuotas(providerInstanceId, sources).map(({ window }) => window),
  ];
  const providerId = model?.split("/")[0];
  const readings = windows
    .filter(
      (window) =>
        windowLimitsModel(window, model) &&
        (!window.modelIds || (model !== null && window.modelIds.includes(model))) &&
        (!window.providerIds ||
          (providerId !== undefined && window.providerIds.includes(providerId))),
    )
    .map((window) => ({ ...window, left: remainingPercent(window) }));
  const pooled = resolved?.kind === "pool" ? resolved.windows : [];
  return compactQuotas(
    [
      ...readings,
      ...pooled.map((window) => ({
        label: window.label,
        kind: window.kind,
        left: Math.round(window.remainingPercent),
      })),
    ],
    now,
  );
}

const RECENT_USE_MS = 30 * 24 * 60 * 60_000;

/** Each provider's weekly limit, starting with the provider of the most chats in the last 30 days. */
export function weeklyLimitsByUse(
  presentations: LimitPresentations,
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "providerInstanceId" | "updatedAt">
  >,
  now: number,
) {
  const drivers = new Map(
    [...presentations].flatMap(([environmentId, { serverConfig }]) =>
      (serverConfig?.providers ?? []).map(
        ({ instanceId, driver }) => [`${environmentId}:${instanceId}`, driver] as const,
      ),
    ),
  );
  const chats = new Map<ProviderDriverKind, number>();
  for (const { environmentId, providerInstanceId, updatedAt } of threads) {
    const driver = drivers.get(`${environmentId}:${providerInstanceId}`);
    if (driver === undefined || Date.parse(updatedAt) < now - RECENT_USE_MS) continue;
    chats.set(driver, (chats.get(driver) ?? 0) + 1);
  }
  return collectLimitPools(collectLimitAccounts(presentations), now)
    .flatMap((pool) => {
      const windows = displayLimitWindows(pool);
      // A plan without a weekly limit, such as Cursor's, has a monthly one.
      const window =
        windows.find(({ kind }) => kind === "weekly") ??
        windows.find(({ kind }) => kind === "monthly") ??
        windows[0];
      return window ? [{ driver: pool.driver, used: window.usedPercent }] : [];
    })
    .sort((left, right) => (chats.get(right.driver) ?? 0) - (chats.get(left.driver) ?? 0));
}
