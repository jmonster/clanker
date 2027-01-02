import { chatQuotas } from "@t3tools/client-runtime/state/thread-usage";
import {
  USAGE_GAUGE,
  USAGE_RINGS_WIDTH,
  usageRings,
} from "@t3tools/client-runtime/state/usage-display";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import { useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { barColor } from "../usage/UsageLimits";

const CENTER = USAGE_RINGS_WIDTH / 2;
const GAUGE_CENTER = USAGE_GAUGE.width / 2;

/** What is left of this chat's context and its subscription's limits, with the figures in a popover. */
export function ChatUsage({
  usedTokens,
  maxTokens,
  usedPercentage,
  autoCompactThreshold,
  providerInstanceId,
  model,
  providers,
  sources,
}: {
  // Plain numbers, so the composer around the rings re-renders only when one changes.
  readonly usedTokens: number | null;
  readonly maxTokens: number | null;
  readonly usedPercentage: number | null;
  readonly autoCompactThreshold: number | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const quotas = chatQuotas(providerInstanceId, model, providers, sources, now);
  if (usedTokens === null && !quotas.length) return null;

  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const limitColor = provider ? barColor(provider.driver) : "var(--foreground)";
  const reading = usageRings(
    usedTokens === null ? null : { usedTokens, maxTokens, usedPercentage, autoCompactThreshold },
    quotas,
    now,
    locale,
    m,
  );
  const rings = reading.rings.map((ring, index) => ({
    ...ring,
    color: ring.low ? "var(--destructive)" : index === 0 ? "var(--foreground)" : limitColor,
    opacity: ring.pale && !ring.low ? 0.55 : 1,
  }));
  const rows = rings.filter(({ reported }) => reported);

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        aria-label={rows
          .flatMap(({ label, figure, detail }) => [label, figure, detail])
          .filter(Boolean)
          .join(", ")}
        render={<Button type="button" size="icon-lg" variant="ghost" className="-my-1 shrink-0" />}
      >
        <svg
          aria-hidden
          viewBox={`0 0 ${USAGE_RINGS_WIDTH} ${USAGE_RINGS_WIDTH}`}
          className="size-9"
          fill="none"
          strokeWidth={reading.stroke}
        >
          {rings.map(({ radius, dashes, color, opacity }) => (
            <g key={radius} stroke={color}>
              <circle cx={CENTER} cy={CENTER} r={radius} opacity={0.2} />
              {dashes ? (
                <circle
                  cx={CENTER}
                  cy={CENTER}
                  r={radius}
                  opacity={opacity}
                  strokeLinecap="round"
                  strokeDasharray={dashes}
                  transform={`rotate(-90 ${CENTER} ${CENTER})`}
                />
              ) : null}
            </g>
          ))}
          {reading.tokens ? (
            <text
              x={CENTER}
              y={CENTER}
              fill={rings[0]?.color}
              fontSize={reading.textSize}
              textAnchor="middle"
              dominantBaseline="central"
              className="font-semibold tracking-tight tabular-nums"
            >
              {reading.tokens}
            </text>
          ) : null}
        </svg>
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" padding="compact" touchBackdrop>
        <div className="grid min-w-52 gap-3 py-1">
          {rows.map(({ radius, label, figure, detail, color, opacity, low, gaugeDashes }) => (
            <div key={radius} className="flex items-center gap-3">
              <svg
                aria-hidden
                viewBox={`0 0 ${USAGE_GAUGE.width} ${USAGE_GAUGE.width}`}
                className="size-8 shrink-0"
                fill="none"
                stroke={color}
                strokeWidth={USAGE_GAUGE.stroke}
              >
                <circle cx={GAUGE_CENTER} cy={GAUGE_CENTER} r={USAGE_GAUGE.radius} opacity={0.2} />
                {gaugeDashes ? (
                  <circle
                    cx={GAUGE_CENTER}
                    cy={GAUGE_CENTER}
                    r={USAGE_GAUGE.radius}
                    opacity={opacity}
                    strokeLinecap="round"
                    strokeDasharray={gaugeDashes}
                    transform={`rotate(-90 ${GAUGE_CENTER} ${GAUGE_CENTER})`}
                  />
                ) : null}
              </svg>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-4 text-sm">
                  <span>{label}</span>
                  <span className={cn("font-semibold tabular-nums", low && "text-destructive")}>
                    {figure}
                  </span>
                </div>
                <div className="text-xs text-muted-foreground tabular-nums">{detail}</div>
              </div>
            </div>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
