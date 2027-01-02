import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

const formats = new Map<string, Intl.NumberFormat>();

function formatNumber(value: number, locale: string | undefined): string {
  const key = locale ?? "";
  let format = formats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: false });
    formats.set(key, format);
  }
  return format.format(value);
}

// Callers pass `useFormattingLocale()` so the React Compiler re-formats on a language switch.
export function formatContextWindowTokens(
  value: number | null,
  locale: string | undefined,
): string {
  if (value === null || !Number.isFinite(value)) {
    return formatNumber(0, locale);
  }
  if (value < 1_000) {
    return formatNumber(Math.round(value), locale);
  }
  if (value < 10_000) {
    return `${formatNumber(Math.round(value / 100) / 10, locale)}k`;
  }
  if (value < 999_500) {
    return `${formatNumber(Math.round(value / 1_000), locale)}k`;
  }
  return `${formatNumber(Math.round(value / 100_000) / 10, locale)}m`;
}

export function contextReading(
  usage: { readonly usedTokens: number; readonly maxTokens?: number | null } | null,
  locale: string | undefined,
  resolve: M,
) {
  if (!usage) return null;
  const used = formatContextWindowTokens(usage.usedTokens, locale);
  return usage.maxTokens && usage.maxTokens > 0
    ? resolve(
        msg`${{ used }} of ${{ max: formatContextWindowTokens(usage.maxTokens, locale) }} tokens`,
      )
    : resolve(msg`${{ used }} tokens`);
}

interface Quota {
  readonly label: string;
  readonly kind: "session" | "weekly" | "monthly" | "other";
  readonly left: number;
  readonly resetsAt?: string | undefined;
}

// Reserve room for the tightest short and long limits. Never infer a refill from a past reset.
export function compactQuotas(windows: readonly Quota[], now: number) {
  const byKind = new Map<Quota["kind"], Quota>();
  for (const window of windows) {
    if (window.resetsAt && Date.parse(window.resetsAt) <= now) continue;
    const previous = byKind.get(window.kind);
    if (!previous || window.left < previous.left) byKind.set(window.kind, window);
  }
  const tightest = [...byKind.values()].sort((a, b) => a.left - b.left).slice(0, 2);
  const order = ["session", "weekly", "monthly", "other"];
  return tightest.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/** From here a limit or a chat's context is shown in red. */
const LOW_LEFT = 10;

interface ContextUsage {
  readonly usedTokens: number;
  readonly maxTokens?: number | null;
  readonly usedPercentage: number | null;
  readonly autoCompactThreshold?: number | null;
}

/**
 * Whether the provider is about to compact the chat. Claude reports where it does; others do it
 * near the end of the context, as Codex does at 95% of the size that it reports.
 */
export function contextIsLow(context: ContextUsage | null) {
  const end = context?.autoCompactThreshold ?? context?.maxTokens;
  return !!context && !!end && context.usedTokens >= end * (1 - LOW_LEFT / 100);
}

/** As wide as the battery ring on the iPhone Duo's rail. Everywhere else the rings are scaled. */
export const USAGE_RINGS_WIDTH = 41;
// The chat's tokens are in the middle. A third ring leaves them less room, so all get thinner.
const TWO_RINGS = { stroke: 3, radii: [19, 15], textSize: 9.8 };
const THREE_RINGS = { stroke: 2.3, radii: [19.3, 16.2, 13.1], textSize: 8.2 };

/** The arc of a ring that is `left` percent full, as an SVG dash pattern. Null when it is empty. */
function ringDashes(left: number | null, radius: number, stroke: number) {
  const around = 2 * Math.PI * radius;
  // Round ends stick out by half a stroke each. They meet only at 100, so 99 doesn't look full.
  const filled = left === 100 ? around : ((left ?? 0) / 100) * (around - stroke);
  return filled > 0 ? `${filled} ${around}` : null;
}

/** The ring that stands beside each reading where the figures are listed. */
export const USAGE_GAUGE = { width: 36, radius: 15.5, stroke: 5 };

/**
 * Rings that start full and drain with use, outermost first: this chat's context, its short limit,
 * its long one. A chat that has reported nothing yet has all of its context left.
 */
export function usageRings(
  context: ContextUsage | null,
  quotas: readonly Quota[],
  now: number,
  locale: string | undefined,
  resolve: M,
) {
  const contextLeft =
    context === null
      ? 100
      : context.usedPercentage === null
        ? null
        : Math.round(100 - context.usedPercentage);
  const readings = [
    {
      reported: context !== null,
      left: contextLeft,
      low: contextIsLow(context),
      label: resolve(msg({ context: "context window row label" })`Context`),
      detail: contextReading(context, locale, resolve),
    },
    ...quotas.map(({ label, left, resetsAt }) => ({
      reported: true,
      left,
      low: left <= LOW_LEFT,
      label,
      detail: resetsAt
        ? resolve(
            msg`resets in ${{ duration: formatDuration(Date.parse(resetsAt) - now, resolve) }}`,
          )
        : null,
    })),
  ];
  const { stroke, radii, textSize } = readings.length > 2 ? THREE_RINGS : TWO_RINGS;
  const rings = radii.flatMap((radius, index) => {
    const reading = readings[index];
    if (!reading) return [];
    const { reported, left, low, label, detail } = reading;
    return [
      {
        radius,
        dashes: ringDashes(left, radius, stroke),
        gaugeDashes: ringDashes(left, USAGE_GAUGE.radius, USAGE_GAUGE.stroke),
        low,
        pale: index === 1 && quotas.length > 1,
        reported,
        label,
        figure: left === null ? null : resolve(msg`${{ remaining: left }}% left`),
        detail,
      },
    ];
  });
  return {
    rings,
    stroke,
    textSize,
    tokens: context ? formatContextWindowTokens(context.usedTokens, locale) : null,
  };
}
