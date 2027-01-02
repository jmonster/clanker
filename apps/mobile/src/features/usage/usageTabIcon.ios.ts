import { useAtomValue } from "@effect/atom-react";
import { chatContext, weeklyLimitsByUse } from "@t3tools/client-runtime/state/thread-usage";
import { contextIsLow } from "@t3tools/client-runtime/state/usage-display";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { requireNativeModule } from "expo";

import { usageRingsEnabledAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { chatOnScreenAtom } from "../layout/workspace/workspace-selection-store";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { LOW_COLOR, usageProviderKind, useProviderColors } from "./usageProviders";

const COLUMNS = 4;

interface Gauge {
  readonly color: string;
  readonly used: number;
}

const EMPTY = { used: 0, low: false };

/** How much of its context the chat on screen has used, or the last one that was. */
const chatContextUsedAtom = Atom.make((get): typeof EMPTY => {
  const chat = get(chatOnScreenAtom);
  // Kept, not read again: a chat that has left the screen is not worth its traffic.
  if (chat === null) return Option.getOrElse(get.self<typeof EMPTY>(), () => EMPTY);
  if (chat === "new") return EMPTY;
  const context = chatContext(
    get(environmentThreadDetails.quietThreadAtom(chat))?.projection,
    get(environmentThreadDetails.quietVisibleTurnItemsAtom(chat)),
  );
  return { used: Math.round(context?.usedPercentage ?? 0), low: contextIsLow(context) };
}).pipe(Atom.withLabel("mobile-chat-context-used"));

const usageGaugeAtom = Atom.make((get) =>
  get(usageRingsEnabledAtom) === false
    ? {
        context: get(chatContextUsedAtom),
        limits: weeklyLimitsByUse(
          get(environmentPresentations.presentationsWithProvidersAtom),
          get(environmentThreadShells.threadShellsAtom),
          Date.now(),
        ).slice(0, COLUMNS),
      }
    : null,
).pipe(
  Atom.withEquality((left, right) => JSON.stringify(left) === JSON.stringify(right)),
  Atom.withLabel("mobile-usage-tab-gauge"),
);

const draw = (limits: readonly Gauge[], context: Gauge) =>
  requireNativeModule<{ usageTabIcon(limits: readonly Gauge[], context: Gauge): string }>(
    "T3NativeControls",
  ).usageTabIcon(limits, context);

/**
 * The Usage tab's icon as PNG URIs: each provider's weekly limit as a column, and the chat's
 * context as the line below. Null when the user has the rings instead.
 */
export function useUsageTabIcon() {
  const gauge = useAtomValue(usageGaugeAtom);
  const { themeVariables } = useAppearancePreferences();
  const providerColors = useProviderColors();
  if (gauge === null) return null;

  const foreground = themeVariables["--color-foreground"];
  // No limits yet, or none at all, leaves the columns empty.
  const limits = gauge.limits.length
    ? gauge.limits.map(({ driver, used }) => {
        const kind = usageProviderKind(driver);
        return { used, color: kind ? providerColors[kind] : foreground };
      })
    : Array.from({ length: COLUMNS }, () => ({ used: 0, color: foreground }));
  const { used, low } = gauge.context;
  const line = (color: string) => ({ used, color: low ? LOW_COLOR : color });
  return {
    icon: draw(limits, line(foreground)),
    selectedIcon: draw(limits, line(themeVariables["--color-primary"])),
  };
}
