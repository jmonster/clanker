import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as History from "./MessengerHistory.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { MESSENGER_PROJECT_ID, messengerRoute } from "@t3tools/contracts/orchestrationV2";
import * as Cache from "effect/Cache";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        account: Schema.String,
        previews: Schema.optionalKey(Schema.Boolean),
        incoming: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
      }),
      Schema.Struct({
        id: Schema.Number,
        result: Schema.optionalKey(Schema.Unknown),
        failed: Schema.optionalKey(Schema.Boolean),
      }),
    ]),
  ),
);
const chats = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    lastActivity: Schema.Number,
    unreadCount: Schema.Number,
    isMuted: Schema.Boolean,
    snippetSenderID: Schema.optionalKey(Schema.String),
    snippet: Schema.String,
    snippetUnsent: Schema.optionalKey(Schema.Boolean),
    requestList: Schema.optionalKey(Schema.String),
  }),
);
const decodeOlder = Schema.decodeUnknownEffect(Schema.Struct({ hasMore: Schema.Boolean }));
const decodePath = Schema.decodeUnknownEffect(Schema.Struct({ path: Schema.String }));
const unavailable = "Messenger is unavailable";
type Inbox = {
  account: string;
  chats: typeof chats.Type;
  previews: boolean;
  alerts: ReadonlyMap<string, number>;
};
const empty: Inbox = { account: "", chats: [], previews: false, alerts: new Map() };

export function incomingAlerts(
  owner: string,
  rows: typeof chats.Type,
  incoming: ReadonlyMap<string, number>,
  seen: Map<string, number>,
) {
  const alerts = new Map<string, number>();
  for (const [chat, at] of incoming) {
    if (at <= (seen.get(chat) ?? 0)) continue;
    seen.set(chat, at);
    const row = rows.find((t) => t.id === chat);
    if (
      row &&
      row.unreadCount &&
      !row.isMuted &&
      !row.snippetUnsent &&
      row.snippetSenderID !== owner &&
      messengerRoute(`${MESSENGER_PROJECT_ID}:${owner}:${chat}`)
    )
      alerts.set(chat, at);
  }
  return alerts;
}

export const make = Effect.fn("Messenger.make")(function* (
  command: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(yield* HostProcess.HomeDirectory, ".clanker", "messenger");
  const store = yield* History.make(directory);
  const inbox = yield* SubscriptionRef.make(empty);
  const requests = yield* Queue.unbounded<string>();
  const pending = new Map<number, Deferred.Deferred<unknown, string>>();
  let sequence = 0;
  let account = "";
  const call = Effect.fnUntraced(function* (owner: string, method: string, params?: object) {
    if (!owner || account !== owner) return yield* Effect.fail(unavailable);
    const id = ++sequence;
    const result = yield* Deferred.make<unknown, string>();
    pending.set(id, result);
    try {
      const request = yield* encode({ id, account, method, params });
      yield* Queue.offer(requests, request + "\n");
      const value = yield* Deferred.await(result).pipe(Effect.timeout("125 seconds"));
      if (account !== owner) return yield* Effect.fail(unavailable);
      return value;
    } finally {
      pending.delete(id);
    }
  });
  const changes = yield* Queue.sliding<boolean>(1);
  const seen = new Map<string, number>();
  let incoming = new Map<string, number>();
  const clear = Effect.fnUntraced(function* () {
    account = "";
    seen.clear();
    incoming.clear();
    for (const request of pending.values()) yield* Deferred.fail(request, unavailable);
    yield* SubscriptionRef.set(inbox, empty);
  });
  const run = Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(command, [], {
        stdin: { stream: Stream.fromQueue(requests).pipe(Stream.encodeText) },
        stderr: "ignore",
      }),
    );
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapEffect((line) => decode(line)),
      Stream.runForEach(
        Effect.fnUntraced(function* (event) {
          if ("account" in event) {
            if (event.account !== account) yield* clear();
            account = event.account;
            for (const [chat, at] of Object.entries(event.incoming ?? {}))
              incoming.set(chat, Math.max(at, incoming.get(chat) ?? 0));
            if (account) yield* Queue.offer(changes, event.previews === true);
          } else {
            const request = pending.get(event.id);
            if (request)
              yield* event.failed
                ? Deferred.fail(request, unavailable)
                : Deferred.succeed(request, event.result);
          }
        }),
      ),
    );
  });
  yield* run.pipe(Effect.ensuring(clear()), Effect.forkScoped);
  yield* Stream.fromQueue(changes).pipe(
    Stream.runForEach((previews) => {
      const owner = account;
      const candidates = incoming;
      incoming = new Map();
      return call(owner, "threads.list").pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(chats)),
        Effect.flatMap((rows) => {
          if (owner !== account) return Effect.void;
          const visible = rows.filter((row) => !row.requestList && row.lastActivity > 0);
          return SubscriptionRef.set(inbox, {
            account: owner,
            previews,
            chats: visible,
            alerts: incomingAlerts(owner, visible, candidates, seen),
          });
        }),
        Effect.ignore,
      );
    }),
    Effect.forkScoped,
  );

  const target = (state: Inbox, id: ThreadId) => {
    const route = messengerRoute(id);
    return route && route[1] === state.account
      ? state.chats.find((chat) => chat.id === route[2])
      : undefined;
  };
  const read = Effect.fn("Messenger.read")(function* (
    state: Inbox,
    id: ThreadId,
    position: History.Position | undefined,
  ) {
    const chat = target(state, id);
    if (!chat) return { rows: [], more: false };
    const owner = state.account;
    const load = () => store.rows(owner, chat.id, position);
    let batch = yield* load();
    let more = batch.length > 80;
    if (!more && !position?.forward && !position?.guid) {
      // Only a page request beyond the local boundary can reach Messenger.
      const fetch = position !== undefined && batch.length === 0;
      const status = yield* call(owner, fetch ? "messages.fetchOlder" : "messages.canFetchOlder", {
        threadID: chat.id,
      }).pipe(Effect.flatMap(decodeOlder));
      if (fetch) batch = yield* load();
      more = batch.length > 80 || status.hasMore;
      if (fetch && more && !batch.length)
        return yield* Effect.fail("Messenger returned no earlier messages");
    }
    const rows = yield* Effect.forEach(batch.slice(0, 80), (m) =>
      History.message(owner, chat.id, chat.name, m),
    );
    if (position?.forward) rows.reverse();
    const months = !position && rows.length ? yield* store.months(owner, chat.id) : undefined;
    if (account !== owner) return { rows: [], more: false };
    return { rows, more, ...(months ? { months } : {}) };
  });
  const download = Effect.fn("Messenger.media")(function* (id: string) {
    const match = /^fb-file-(\d+)-(\d+)-(\d+)-(\d+)-(\d+)$/.exec(id);
    if (!match) return yield* Effect.fail(unavailable);
    const [, owner, chat, row, date, slot] = match;
    const state = yield* SubscriptionRef.get(inbox);
    if (!owner || !chat || !target(state, ThreadId.make(`conversation:messenger:${owner}:${chat}`)))
      return yield* Effect.fail(unavailable);
    const params = yield* store.attachment(owner, chat, Number(row), Number(date), Number(slot));
    const file = yield* call(owner, "media.download", params).pipe(Effect.flatMap(decodePath));
    const resolved = yield* fs.realPath(file.path);
    const media = yield* fs.realPath(path.join(directory, "media"));
    if (account !== owner || path.dirname(resolved) !== media)
      return yield* Effect.fail(unavailable);
    return resolved;
  });
  // Thumbnails, full views and paired clients can ask for the same bytes concurrently.
  const downloads = yield* Cache.makeWith(download, { capacity: 128, timeToLive: () => 0 });
  return {
    recipients: Effect.fn("Messenger.recipients")(function* (query: string) {
      const state = yield* SubscriptionRef.get(inbox);
      if (!state.account) return [];
      const owner = state.account;
      const local = state.chats
        .filter((t) => t.name.toLowerCase().includes(query.toLowerCase()))
        .slice(0, 50);
      const people = yield* store.contacts(owner, query);
      if (owner !== account) return [];
      return [...local, ...people].slice(0, 50).flatMap(({ id, name }, index) => {
        const threadId = ThreadId.make(`${MESSENGER_PROJECT_ID}:${owner}:${id}`);
        return messengerRoute(threadId)
          ? [
              {
                name,
                address: id,
                threadId,
                ...(index >= local.length ? { newConversation: true as const } : {}),
              },
            ]
          : [];
      });
    }),
    search: Effect.fn("Messenger.search")(function* (query: string, id?: ThreadId) {
      const state = yield* SubscriptionRef.get(inbox);
      const chat = id ? target(state, id) : undefined;
      if (!state.account || (id && !chat)) return [];
      const hits = yield* store.search(state.account, query, chat?.id);
      if (state.account !== account) return [];
      const visible = new Set(state.chats.map((t) => t.id));
      return hits.filter((hit) => visible.has(hit.chat));
    }),
    media: (id: string) => Cache.get(downloads, id),
    alerts: SubscriptionRef.changes(inbox).pipe(
      Stream.drop(1),
      Stream.map(({ account, alerts }) =>
        Array.from(alerts, ([chat, at]) => ({
          threadId: ThreadId.make(`${MESSENGER_PROJECT_ID}:${account}:${chat}`),
          at,
        })),
      ),
    ),
    list: SubscriptionRef.changes(inbox).pipe(
      Stream.map(({ account, chats, previews, alerts }) =>
        account
          ? chats.map((chat) => ({
              chat: account + ":" + chat.id,
              title: chat.name,
              date: chat.lastActivity / 1000,
              ...(alerts.has(chat.id) ? { alertAt: alerts.get(chat.id)! } : {}),
              ...(previews && chat.snippet && !chat.snippetUnsent
                ? { preview: { guid: String(chat.lastActivity), text: chat.snippet.slice(0, 240) } }
                : {}),
              ...(chat.unreadCount ? { unreadAt: chat.lastActivity / 1000 } : {}),
            }))
          : null,
      ),
    ),
    thread: (id: ThreadId) =>
      SubscriptionRef.changes(inbox).pipe(
        Stream.mapEffect((state) => read(state, id, undefined)),
        Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      ),
    page: (id: ThreadId, position: History.Position) =>
      SubscriptionRef.get(inbox).pipe(Effect.flatMap((state) => read(state, id, position))),
    send: Effect.fn("Messenger.send")(function* (
      id: ThreadId,
      text: string,
      files: readonly string[],
      names: readonly string[],
      recipient?: string,
    ) {
      const state = yield* SubscriptionRef.get(inbox);
      const chat = target(state, id);
      const route = messengerRoute(id);
      if (!route || route[1] !== state.account) return yield* Effect.fail(unavailable);
      const threadID = route[2]!;
      if (!chat) {
        if (
          recipient !== threadID ||
          !(yield* store.contacts(state.account, threadID, true)).length
        )
          return yield* Effect.fail(unavailable);
        const opened = yield* call(state.account, "threads.open", { userID: threadID }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))),
        );
        if (opened.id !== threadID) return yield* Effect.fail(unavailable);
      }
      if (files.length) {
        // The client uses each path's basename as the name shown to the recipient.
        const paths = yield* Effect.forEach(files, (file, i) =>
          Effect.gen(function* () {
            const folder = yield* fs.makeTempDirectoryScoped({
              directory: path.dirname(file),
              prefix: "messenger-",
            });
            const name = path.basename(names[i] ?? "").replaceAll("\\", "_");
            const destination = path.join(
              folder,
              !name || name === "." || name === ".." ? path.basename(file) : name,
            );
            yield* fs.link(file, destination);
            return destination;
          }),
        );
        yield* call(state.account, "messages.sendMedia", { threadID, paths });
      }
      if (text.trim()) yield* call(state.account, "messages.send", { threadID, text });
    }, Effect.scoped),
  };
});
export type Messenger = Effect.Success<ReturnType<typeof make>>;
