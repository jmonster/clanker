import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { EnvironmentId, GuestMessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { EnvironmentQueryStore } from "./state/queryPersistence.ts";
import {
  makeMessageLinkPreviews,
  resolveUserMessageDelivery,
  resolveUserMessageFileCards,
  resolveUserMessageGrouping,
  resolveUserMessagePresentation,
  withLiteralBareMarkers,
} from "./userMessage.ts";

describe("message link previews", () => {
  it.effect(
    "restores a sent preview in a reopened conversation without fetching the link again",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("env-mac");
        const href = "https://example.com/report";
        const preview = { title: "Report", image: "data:image/jpeg;base64,ZmFrZQ==" };
        const records = new Map<string, string>();
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentQueryStore, {
            load: (environmentId, key) =>
              Effect.sync(() => Option.fromNullishOr(records.get(`${environmentId}:${key}`))),
            save: (environmentId, key, payload) =>
              Effect.sync(() => {
                records.set(`${environmentId}:${key}`, payload);
              }),
          }),
        );
        const composing = AtomRegistry.make();
        const reopened = AtomRegistry.make();
        const fetchPreview = vi.fn(async () => preview);
        try {
          const sendPreview = makeMessageLinkPreviews(composing, runtime, fetchPreview).prepareSend(
            environmentId,
            href,
          );
          expect(sendPreview).toBeDefined();
          yield* Effect.promise(async () => sendPreview?.());

          const history = makeMessageLinkPreviews(reopened, runtime, fetchPreview);
          const restored = yield* AtomRegistry.toStream(
            reopened,
            history.cached(environmentId, href),
          ).pipe(
            Stream.filter((value) => value !== null),
            Stream.runHead,
          );
          expect(restored).toEqual(Option.some(preview));
          expect(fetchPreview).toHaveBeenCalledTimes(1);
        } finally {
          composing.dispose();
          reopened.dispose();
        }
      }),
  );
});

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](t3-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](t3-context://v1/file/missing)",
      "[report.pdf](t3-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("resolveUserMessagePresentation", () => {
  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });
});

describe("resolveUserMessageDelivery", () => {
  const steer = (status: "pending" | "completed") => ({
    role: "user",
    text: "steer",
    inputIntent: "steer" as const,
    projectedItem: { item: { status } },
  });

  it.each([
    { previous: "completed", label: { isSteer: true, state: "unread" } },
    { previous: "pending", label: null },
  ] as const)("labels an unread steer below a $previous one: $label", ({ previous, label }) => {
    const current = steer("pending");
    expect(
      resolveUserMessageDelivery({
        intent: current.inputIntent,
        status: current.projectedItem.item.status,
        continuesSteer: resolveUserMessageGrouping(current, steer(previous), undefined)
          .continuesSteer,
      }),
    ).toEqual(label);
  });
});

describe("withLiteralBareMarkers", () => {
  it.each([
    ["1.", "1\\."],
    ["-", "\\-"],
    ["##", "\\##"],
    [">", "\\>"],
    ["1.\r\n\n2)", "1\\.\r\n\n2\\)"],
  ])("keeps the typed marker of %j visible", (text, literal) => {
    expect(withLiteralBareMarkers(text)).toBe(literal);
  });

  it.each(["1. a\n2.", "# Title", "---"])("leaves %j as Markdown", (text) => {
    expect(withLiteralBareMarkers(text)).toBe(text);
  });
});
