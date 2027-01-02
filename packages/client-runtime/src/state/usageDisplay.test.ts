import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import { compactQuotas, contextReading } from "./usageDisplay.ts";

describe("chat usage", () => {
  it("distinguishes missing usage, a real zero and an unknown capacity", () => {
    expect(contextReading(null, "en", mSource)).toBeNull();
    expect(contextReading({ usedTokens: 0, maxTokens: 200_000 }, "en", mSource)).toBe(
      "0 of 200k tokens",
    );
    expect(contextReading({ usedTokens: 1_500, maxTokens: null }, "en", mSource)).toBe(
      "1.5k tokens",
    );
    expect(contextReading({ usedTokens: 48_000, maxTokens: 1_000_000 }, "en", mSource)).toBe(
      "48k of 1m tokens",
    );
  });

  it("keeps depleted limits visible and drops expired readings without assuming a refill", () => {
    const session = { kind: "session", label: "Session", left: 35 } as const;
    const weekly = { kind: "weekly", label: "Weekly", left: 0 } as const;
    const resetsAt = "2026-12-01T01:00:00Z";
    expect(
      compactQuotas(
        [
          weekly,
          { ...session, left: 5, resetsAt },
          session,
          { ...weekly, left: 88 },
          { kind: "monthly", label: "Monthly", left: 99 },
        ],
        Date.parse(resetsAt),
      ),
    ).toEqual([session, weekly]);
  });
});
