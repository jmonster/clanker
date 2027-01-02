import type {
  OrchestrationV2ProjectedTurnItem as Row,
  OrchestrationV2ThreadHistoryPage as Page,
  OrchestrationV2ThreadProjection as Projection,
} from "@t3tools/contracts/orchestrationV2";
import { oldestHistorySeam, type ThreadHistoryMeta } from "./threadHistoryMerge.ts";

const liveSize = 80;
const readingSize = 3 * liveSize;

function key(row: Row) {
  return row.item.type === "user_message" ? row.item.participant?.historyKey : undefined;
}

// A conversation has a moving live page and at most one reading window. The
// cursor between them advances from the reading end, even after a distant jump.
export function conversationHistory(
  current: Projection,
  previous: ThreadHistoryMeta,
  update: { snapshot: Projection } | { page: Page; forward: boolean },
): { projection: Projection; history: ThreadHistoryMeta } {
  const old = current.visibleTurnItems;
  const snapshot = "snapshot" in update ? update.snapshot : undefined;
  const live = snapshot?.visibleTurnItems ?? old.slice(-liveSize);
  const firstLive = live[0];
  const page = "page" in update ? update.page : undefined;
  const forward = "forward" in update && update.forward;
  const jump = page?.detached === true && !forward;
  const previousReading = old.slice(0, -liveSize);
  let more = page && !forward ? page.hasMoreHistory : previous.hasMoreHistory;
  let gap = Boolean(previous.gaps?.length);
  let reading: ReadonlyArray<Row>;
  if (snapshot) {
    const overlap = old.findIndex((row) => row.sourceItemId === firstLive?.sourceItemId);
    reading = gap ? previousReading : overlap < 0 ? old : old.slice(0, overlap);
    gap ||= overlap < 0;
  } else if (jump) {
    reading = page.items;
    gap = true;
  } else if (forward) {
    reading = [...previousReading, ...(page?.items ?? [])];
    gap = (page?.items.length ?? 0) >= liveSize;
  } else {
    reading = [...(page?.items ?? []), ...previousReading];
  }
  const boundary = reading.findIndex((row) => row.sourceItemId === firstLive?.sourceItemId);
  if (boundary >= 0) {
    reading = reading.slice(0, boundary);
    gap = false;
  }
  if (reading.length > readingSize) {
    if (forward) {
      reading = reading.slice(-readingSize);
      more = true;
    } else {
      reading = reading.slice(0, readingSize);
      gap = true;
    }
  }
  // Display ordinals are local to this window. The database cursor keeps the
  // full nanosecond timestamp and row id, including ties and backfilled messages.
  const firstOrdinal = (firstLive?.item.ordinal ?? 2147483647) - reading.length;
  const rows = reading.map((row, index) =>
    row.item.ordinal === firstOrdinal + index
      ? row
      : { ...row, item: { ...row.item, ordinal: firstOrdinal + index } },
  );
  const visibleTurnItems = [...rows, ...live];
  const first = visibleTurnItems[0];
  const last = rows.at(-1);
  const seam = oldestHistorySeam(live);
  const top = first && more ? key(first) : undefined;
  const end = last && gap ? key(last) : undefined;
  const byId = new Map(current.messages.map((message) => [message.id, message]));
  for (const message of snapshot?.messages ?? page?.messages ?? []) byId.set(message.id, message);
  return {
    projection: {
      ...(snapshot ?? current),
      visibleTurnItems,
      turnItems: visibleTurnItems.map((row) => row.item),
      messages: visibleTurnItems.flatMap(({ item }) => {
        const message = item.type === "user_message" && byId.get(item.messageId);
        return message ? [message] : [];
      }),
    },
    history: {
      expanded: true,
      loading: false,
      error: null,
      latestLocalTurnOrdinal: null,
      hasMoreHistory: Boolean(top),
      historyCursor: top ? `${top}:${firstOrdinal}` : null,
      ...(top && first
        ? { topSeam: { seamItemId: first.sourceItemId, ordinal: first.item.ordinal } }
        : {}),
      ...(end && seam && last
        ? {
            gaps: [
              {
                ...seam,
                afterOrdinal: last.item.ordinal,
                cursor: `after:${end}:${last.item.ordinal}`,
              },
            ],
          }
        : {}),
    },
  };
}
