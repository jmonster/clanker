import { expect, it } from "@effect/vitest";
import { incomingAlerts } from "./Messenger.ts";

it("does not reannounce read, muted, withdrawn or outgoing messages on a later update", () => {
  const seen = new Map<string, number>();
  const incoming = new Map([["12", 100]]);
  const chat = {
    id: "12",
    name: "Group",
    lastActivity: 100,
    unreadCount: 1,
    isMuted: false,
    snippet: "",
  };
  for (const state of [
    { unreadCount: 0 },
    { isMuted: true },
    { snippetUnsent: true },
    { snippetSenderID: "11" },
  ]) {
    seen.clear();
    expect(incomingAlerts("11", [{ ...chat, ...state }], incoming, seen).size).toBe(0);
    expect(incomingAlerts("11", [chat], incoming, seen).size).toBe(0);
  }
  const next = new Map([["12", 101]]);
  expect(incomingAlerts("11", [chat], next, seen)).toEqual(next);
  expect(incomingAlerts("11", [chat], next, seen).size).toBe(0);
});
