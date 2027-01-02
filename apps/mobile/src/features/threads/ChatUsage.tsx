import { useAtomValue } from "@effect/atom-react";
import { chatContext, chatQuotas } from "@t3tools/client-runtime/state/thread-usage";
import {
  USAGE_GAUGE,
  USAGE_RINGS_WIDTH,
  usageRings,
} from "@t3tools/client-runtime/state/usage-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { useLocale, useMessages } from "gt-react-native";
import { Fragment, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { Circle, Svg } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { useEnvironmentServerConfig } from "../../state/entities";
import { usageRingsEnabledAtom } from "../../state/preferences";
import { useQuietThreadStructure, useQuietVisibleTurnItems } from "../../state/use-thread-detail";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/adaptive-workspace-context";
import { visibleNavigationTabs } from "../layout/workspace/navigation-tab-order";
import {
  useHiddenNavigationTabs,
  useNavigationTabOrder,
} from "../layout/workspace/navigation-tabs";
import { useSidebarWorkspaceTabs } from "../layout/workspace/useSystemWorkspaceTabBar";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { LOW_COLOR, usageProviderKind, useProviderColors } from "../usage/usageProviders";
import { ChatUsagePopover } from "./ChatUsagePopover";

const CENTER = USAGE_RINGS_WIDTH / 2;
const GAUGE_CENTER = USAGE_GAUGE.width / 2;
const PALE = 0.55;
const TRACK = 0.2;

export interface ChatUsageTarget {
  readonly environmentId: EnvironmentId;
  /** Null until the chat is on the server; only the limits are known then. */
  readonly threadRef: ScopedThreadRef | null;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}

/**
 * Where the rings go: in the bar on the Duo's rail and in a wide window, and in the composer on an
 * iPhone, where the title needs the bar. Null where the Usage tab beside the chat shows the same.
 */
export function useChatUsagePlace(): "bar" | "composer" | null {
  const metrics = useNativeLayoutMetrics();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const sidebarTabs = useSidebarWorkspaceTabs();
  const ringsEnabled = useAtomValue(usageRingsEnabledAtom);
  const tabs = visibleNavigationTabs(useNavigationTabOrder(), useHiddenNavigationTabs());
  const onRail = metrics !== null && metrics.verticalBarEdge !== "none";
  if (!onRail && metrics?.horizontalSizeClass !== "regular") return "composer";
  // A sidebar that floats over the chat takes the tabs away with it.
  const tabsBesideChat =
    Platform.OS === "ios" &&
    (onRail ||
      (layout.variant === "expanded" && panes.primarySidebarVisible && sidebarTabs !== "toolbar"));
  return ringsEnabled !== true && tabsBesideChat && tabs.includes("usage") ? null : "bar";
}

/** Null until the provider has reported this chat's context or a limit. */
export function useChatUsage({ environmentId, threadRef, instanceId, model }: ChatUsageTarget) {
  const config = useEnvironmentServerConfig(environmentId);
  const projection = useQuietThreadStructure(threadRef)?.projection;
  const items = useQuietVisibleTurnItems(threadRef);
  const now = useNowMinuteMs();
  const context = chatContext(projection, items);
  const providers = config?.providers ?? [];
  const quotas = chatQuotas(instanceId, model, providers, config?.usageLimitSources ?? [], now);
  if (!context && !quotas.length) return null;
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return { context, quotas, provider, now };
}

/** What is left of this chat's context and its subscription's limits; a tap lists the figures. */
export function ChatUsage({
  size,
  className,
  ...target
}: ChatUsageTarget & {
  /** The rings' width; `className` gives the button around them its size. */
  readonly size: number;
  readonly className: string;
}) {
  const m = useMessages();
  const locale = useLocale();
  const { themeVariables } = useAppearancePreferences();
  const providerColors = useProviderColors();
  const usage = useChatUsage(target);
  const [open, setOpen] = useState(false);
  if (!usage) return null;

  const { context, quotas, provider, now } = usage;
  const foreground = themeVariables["--color-foreground"];
  const kind = usageProviderKind(provider?.driver ?? "");
  const limitColor = kind ? providerColors[kind] : foreground;
  const reading = usageRings(context, quotas, now, locale, m);
  const rings = reading.rings.map((ring, index) => ({
    ...ring,
    color: ring.low
      ? LOW_COLOR
      : themeColorWithAlpha(index === 0 ? foreground : limitColor, ring.pale ? PALE : 1),
  }));
  const rows = rings.filter(({ reported }) => reported);
  const spoken = (row: (typeof rows)[number]) =>
    [row.label, row.figure, row.detail].filter(Boolean).join(", ");

  return (
    <View>
      <Pressable
        accessibilityLabel={rows.map(spoken).join(", ")}
        accessibilityRole="button"
        className={`items-center justify-center rounded-full ${className}`}
        onPress={() => setOpen(true)}
      >
        <Svg
          width={size}
          height={size}
          viewBox={`0 0 ${USAGE_RINGS_WIDTH} ${USAGE_RINGS_WIDTH}`}
          fill="none"
        >
          {rings.map(({ radius, dashes, color }) => (
            <Fragment key={radius}>
              <Circle
                cx={CENTER}
                cy={CENTER}
                r={radius}
                stroke={themeColorWithAlpha(color, TRACK)}
                strokeWidth={reading.stroke}
              />
              {dashes ? (
                <Circle
                  cx={CENTER}
                  cy={CENTER}
                  r={radius}
                  stroke={color}
                  strokeWidth={reading.stroke}
                  strokeLinecap="round"
                  strokeDasharray={dashes}
                  transform={`rotate(-90 ${CENTER} ${CENTER})`}
                />
              ) : null}
            </Fragment>
          ))}
        </Svg>
        {reading.tokens ? (
          <View
            pointerEvents="none"
            style={StyleSheet.absoluteFill}
            className="items-center justify-center"
          >
            <Text
              allowFontScaling={false}
              className="font-t3-bold tracking-tight tabular-nums"
              style={{
                color: rings[0]?.color,
                fontSize: (reading.textSize * size) / USAGE_RINGS_WIDTH,
              }}
            >
              {reading.tokens}
            </Text>
          </View>
        ) : null}
      </Pressable>
      {open ? (
        <ChatUsagePopover onClose={() => setOpen(false)}>
          <View className="w-[280px] gap-4 p-4">
            {rows.map((row) => (
              <View
                key={row.radius}
                accessible
                accessibilityLabel={spoken(row)}
                className="flex-row items-center gap-3"
              >
                <Svg
                  width={USAGE_GAUGE.width}
                  height={USAGE_GAUGE.width}
                  viewBox={`0 0 ${USAGE_GAUGE.width} ${USAGE_GAUGE.width}`}
                  fill="none"
                >
                  <Circle
                    cx={GAUGE_CENTER}
                    cy={GAUGE_CENTER}
                    r={USAGE_GAUGE.radius}
                    stroke={themeColorWithAlpha(row.color, TRACK)}
                    strokeWidth={USAGE_GAUGE.stroke}
                  />
                  {row.gaugeDashes ? (
                    <Circle
                      cx={GAUGE_CENTER}
                      cy={GAUGE_CENTER}
                      r={USAGE_GAUGE.radius}
                      stroke={row.color}
                      strokeWidth={USAGE_GAUGE.stroke}
                      strokeLinecap="round"
                      strokeDasharray={row.gaugeDashes}
                      transform={`rotate(-90 ${GAUGE_CENTER} ${GAUGE_CENTER})`}
                    />
                  ) : null}
                </Svg>
                <View className="min-w-0 flex-1">
                  <View className="flex-row items-baseline justify-between gap-3">
                    <Text className="shrink text-base text-foreground" numberOfLines={1}>
                      {row.label}
                    </Text>
                    {row.figure ? (
                      <Text
                        className="text-lg font-t3-bold tabular-nums text-foreground"
                        style={row.low ? { color: LOW_COLOR } : undefined}
                      >
                        {row.figure}
                      </Text>
                    ) : null}
                  </View>
                  {row.detail ? (
                    <Text className="text-sm tabular-nums text-foreground-muted">{row.detail}</Text>
                  ) : null}
                </View>
              </View>
            ))}
          </View>
        </ChatUsagePopover>
      ) : null}
    </View>
  );
}
