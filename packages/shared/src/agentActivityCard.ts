import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";

const MINUTE = 60_000;
const MAX_ROWS = 5;

/** `keptMs` ends rows of a Mac that went offline, and of work that ended a while ago. */
const PHASES = {
  waiting_for_approval: { rank: 0, status: "Approval", keptMs: 24 * 60 * MINUTE },
  waiting_for_input: { rank: 0, status: "Input", keptMs: 24 * 60 * MINUTE },
  starting: { rank: 1, status: "Connecting", keptMs: 120 * MINUTE },
  running: { rank: 1, status: "Working", keptMs: 120 * MINUTE },
  stale: { rank: 2, status: "Waiting", keptMs: 24 * 60 * MINUTE },
  failed: { rank: 3, status: "Failed", keptMs: 15 * MINUTE },
  completed: { rank: 3, status: "Done", keptMs: 15 * MINUTE },
} satisfies Record<RelayAgentActivityState["phase"], object>;

export const isFinished = ({ phase }: Pick<RelayAgentActivityState, "phase">) =>
  phase === "completed" || phase === "failed";

// The timestamps choose and order the five rows, but neither surface displays them.
export function agentActivityCardKey(card: RelayAgentActivityAggregateState | null): string {
  return JSON.stringify(card, (key, value: unknown) => (key === "updatedAt" ? undefined : value));
}

// A card has to fit in one notification.
const short = (text: string) => (text.length > 120 ? `${text.slice(0, 117).trimEnd()}...` : text);

/** What Clanker's cards and widget show of its agents: those at work, then those that just ended. */
export function agentActivityCard(
  states: ReadonlyArray<RelayAgentActivityState>,
  nowMs: number,
): RelayAgentActivityAggregateState | null {
  const shown = states
    .filter(({ phase, updatedAt }) => nowMs - Date.parse(updatedAt) <= PHASES[phase].keptMs)
    .sort(
      (a, b) =>
        PHASES[a.phase].rank - PHASES[b.phase].rank || b.updatedAt.localeCompare(a.updatedAt),
    );
  const first = shown[0];
  if (first === undefined) return null;
  return {
    title: "Clanker",
    subtitle: !isFinished(first)
      ? "Agent work in progress"
      : first.phase === "failed"
        ? "Agent work failed"
        : "Agent work completed",
    activeCount: shown.filter((state) => !isFinished(state)).length,
    updatedAt: shown.reduce(
      (latest, { updatedAt }) => (updatedAt > latest ? updatedAt : latest),
      first.updatedAt,
    ),
    activities: shown.slice(0, MAX_ROWS).map((state) => ({
      environmentId: state.environmentId,
      threadId: state.threadId,
      projectTitle: short(state.projectTitle),
      threadTitle: short(state.threadTitle),
      modelTitle: short(state.modelTitle),
      phase: state.phase,
      status: PHASES[state.phase].status,
      updatedAt: state.updatedAt,
      deepLink: state.deepLink,
    })),
  };
}
