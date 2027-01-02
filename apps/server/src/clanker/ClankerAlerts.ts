import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import {
  agentActivityCard,
  agentActivityCardKey,
  isFinished,
} from "@t3tools/shared/agentActivityCard";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ClankerHelper from "./ClankerHelper.ts";

/** Tells the user's phones about a thread, in place of T3's relay. Undefined off the Mac. */
export const makePublish = Effect.gen(function* () {
  const helper = yield* ClankerHelper.ClankerHelper;
  if (helper === null) return undefined;
  const scope = yield* Effect.scope;
  const sending = yield* Semaphore.make(1);
  const working = new Map<ThreadId, RelayAgentActivityState>();
  const alerted = new Map<ThreadId, string>();
  let lastResult: RelayAgentActivityState | null = null;
  let cardScheduled = false;
  let sentCard: { key: string; at: number } | undefined;
  let paused = false;

  const send = (delivery: ClankerHelper.ClankerDelivery) =>
    Effect.suspend(() => (paused ? Effect.void : helper.send(delivery))).pipe(
      Effect.catch((cause) => {
        // Apple asked for fewer notifications.
        paused = cause._tag === "ClankerHelperError" && cause.exitCode === 4;
        return Effect.logWarning("Could not alert the user's phones", { cause });
      }),
      sending.withPermit,
    );

  const messages = helper.conversations?.messengerAlerts;
  if (messages) {
    const threads = yield* ThreadManagementService;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
      .getEnvironmentId;
    yield* messages.pipe(
      Stream.runForEach((batch) =>
        Effect.forEach(
          batch,
          Effect.fnUntraced(
            function* ({ threadId, at }) {
              const shell = yield* threads.getThreadShell(threadId);
              if (
                shell &&
                (shell.archivedAt ||
                  isSnoozed(shell, at) ||
                  (shell.lastVisitedAt?.epochMilliseconds ?? 0) >= at)
              )
                return;
              yield* send({
                environmentId,
                alert: { threadId, phase: "messenger" },
                activity: null,
              });
            },
            Effect.catch(() => Effect.logWarning("Could not check conversation alert settings.")),
          ),
          { discard: true },
        ),
      ),
      Effect.forkScoped,
    );
  }
  // Each Mac has one card. Sample the latest state once per burst, including when
  // every running thread renews its lease at the same time.
  const updateCard = Effect.fn("ClankerAlerts.updateCard")(function* (
    environmentId: EnvironmentId,
  ) {
    yield* Effect.sleep("3 seconds");
    const now = yield* Clock.currentTimeMillis;
    cardScheduled = false;
    const activity = agentActivityCard(
      working.size === 0 && lastResult ? [lastResult] : [...working.values()],
      now,
    );
    const key = agentActivityCardKey(activity);
    if (sentCard?.key === key && now - sentCard.at < 4 * 60_000) return;
    yield* send({ environmentId, alert: null, activity });
    sentCard = { key, at: now };
  });

  return Effect.fn("ClankerAlerts.publish")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly state: RelayAgentActivityState | null;
    /** What a finished or waiting thread finished or waits for. */
    readonly runId: string | null | undefined;
    readonly requestId: string | null;
  }) {
    const { environmentId, threadId, state } = input;
    const finished = state !== null && isFinished(state);
    if (state === null || finished) working.delete(threadId);
    else working.set(threadId, state);

    let alert: ClankerHelper.ClankerDelivery["alert"] = null;
    if (state !== null && (finished || state.phase.startsWith("waiting_"))) {
      // The state comes again when only a title changed.
      const reason = `${state.phase}/${(finished ? input.runId : input.requestId) ?? state.updatedAt}`;
      if (alerted.get(threadId) !== reason) alert = { threadId, phase: state.phase };
      alerted.set(threadId, reason);
    } else {
      alerted.delete(threadId);
    }
    lastResult = finished ? state : null;
    if (!cardScheduled && !paused) {
      cardScheduled = true;
      yield* updateCard(environmentId).pipe(Effect.forkIn(scope));
    }
    if (alert) {
      yield* send({ environmentId, alert, activity: null }).pipe(Effect.forkIn(scope));
    }
  });
});
