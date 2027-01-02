import {
  ChatAttachmentId,
  ChatImageAttachment,
  ChatFileAttachment,
} from "@t3tools/contracts/chatAttachment";
import {
  ConversationMonth,
  ConversationParticipant,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadsInput,
  conversationRoute,
  conversationSettleHolds,
  APPLE_MESSAGES_PROJECT_ID,
  MESSENGER_PROJECT_ID,
  messengerRoute,
  isNewConversation,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { MessageId, CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
} from "@t3tools/contracts/providerPolicy";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { selectThreadSearchResult } from "../orchestration-v2/ThreadFind.ts";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import type { CommandReceiptStoreV2Shape } from "../orchestration-v2/CommandReceiptStore.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import type { Messenger } from "./Messenger.ts";
import type { ClankerHelper } from "./ClankerHelper.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { emptyProjection, threadShellFromProjection } from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { importedMessageEvents } from "../orchestration-v2/importedHistory.ts";

const apple = {
  projectId: APPLE_MESSAGES_PROJECT_ID,
  instanceId: ProviderInstanceId.make("apple-messages"),
  title: "Apple Messages",
  model: "iMessage",
  root: "imessage://",
};
const facebook = {
  projectId: MESSENGER_PROJECT_ID,
  instanceId: ProviderInstanceId.make("facebook-messenger"),
  title: "Messenger",
  model: "Messenger",
  root: "messenger://",
};
const source = (id: string) => (messengerRoute(id) ? facebook : apple);
const chatNumber = (id: ThreadId) =>
  conversationRoute(id)?.[1] ?? /^conversation:apple:([1-9]\d*)$/.exec(id)?.[1];

const Chat = Schema.Struct({
  chat: Schema.Union([Schema.Number, Schema.String]),
  unreadAt: Schema.optionalKey(Schema.Number),
  alertAt: Schema.optionalKey(Schema.Number),
  preview: Schema.optionalKey(Schema.Struct({ guid: Schema.String, text: Schema.String })),
  route: Schema.optional(Schema.String),
  title: Schema.String,
  date: Schema.Number,
});
const Message = Schema.Struct({
  id: Schema.String,
  row: Schema.Number,
  sortDate: Schema.String,
  months: Schema.optionalKey(Schema.Array(ConversationMonth)),
  chat: Schema.String,
  addresses: Schema.optionalKey(Schema.Array(Schema.String)),
  quote: ConversationParticipant.fields.quote,
  reactions: ConversationParticipant.fields.reactions,
  delivery: ConversationParticipant.fields.delivery,
  effect: ConversationParticipant.fields.effect,
  service: ConversationParticipant.fields.service,
  event: ConversationParticipant.fields.event,
  edited: ConversationParticipant.fields.edited,
  title: Schema.String,
  sender: Schema.optional(Schema.String),
  outgoing: Schema.Boolean,
  date: Schema.Number,
  text: Schema.optional(Schema.String),
  linkPreview: Schema.optional(
    Schema.Struct({
      url: Schema.String,
      title: Schema.optionalKey(Schema.String),
      summary: Schema.optionalKey(Schema.String),
      image: Schema.optionalKey(Schema.Number),
    }),
  ),
  withdrawn: Schema.Boolean,
  attachments: Schema.Array(
    Schema.Struct({
      id: Schema.Union([Schema.Number, Schema.String]),
      name: Schema.String,
      mime: Schema.String,
      size: Schema.Number,
    }),
  ),
});
const decodeMatches = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        guid: Schema.String,
        date: Schema.Number,
        count: Schema.Number,
        snippet: Schema.optional(Schema.String),
      }),
    ),
  ),
);
const isImage = Schema.is(ChatImageAttachment);
const isFile = Schema.is(ChatFileAttachment);
const decodeChats = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(Schema.Array(Chat))),
);
const decodeMessages = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Message)));

function conversation(id: ThreadId, title: string, date: number): OrchestrationV2AppThread {
  const { projectId, instanceId, model } = source(id);
  const at = DateTime.makeUnsafe(Math.round(date * 1000));
  return {
    id,
    projectId,
    providerInstanceId: instanceId,
    title: title.trim() || model,
    modelSelection: { instanceId, model },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    createdBy: "system",
    creationSource: "server",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    activeProviderThreadId: null,
    branch: null,
    worktreePath: null,
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    lastVisitedAt: null,
  };
}

// Only organization needs a durable T3 record. No address or conversation text goes into agent history.
export const ensureThread = Effect.fn("AppleMessages.ensureThread")(function* (
  threads: Pick<ThreadManagementServiceShape, "dispatch" | "getThreadShell">,
  threadId: ThreadId,
  latestMessageAt?: DateTime.Utc | null,
) {
  const shell = yield* threads.getThreadShell(threadId);
  if (shell) {
    // The orchestrator judges a command by the record alone, so a settle that a later message
    // ended leaves the record first. No anchor: the chat keeps its place among the active ones.
    if (
      latestMessageAt &&
      shell.settledOverride === "settled" &&
      !conversationSettleHolds(shell, latestMessageAt)
    )
      yield* threads.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`lapsed:${threadId}:${shell.settledAt?.epochMilliseconds}`),
        threadId,
        reason: "user",
        restoreUnsettledAt: null,
      });
    return;
  }
  const { projectId, instanceId, title, model } = source(threadId);
  yield* threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:" + threadId),
    threadId,
    projectId,
    title,
    createdBy: "system",
    creationSource: "server",
    modelSelection: { instanceId, model },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
  });
});

type Chats = readonly (typeof Chat.Type)[] | null;
/** A service's chats. A chat keeps its row until it changes, so a change shows as another row. */
interface Listing {
  readonly project: OrchestrationProjectShell;
  readonly rows: ReadonlyMap<
    ThreadId,
    { readonly source: string; readonly shell: OrchestrationV2ThreadShell }
  >;
}

const listings = (provider: typeof apple) =>
  Stream.mapAccum(
    (): Listing["rows"] => new Map(),
    (previous, chats: Chats) => {
      const { projectId } = provider;
      const rows = new Map<ThreadId, { source: string; shell: OrchestrationV2ThreadShell }>();
      for (const chat of chats ?? []) {
        const id = ThreadId.make(`${projectId}:${chat.chat}${chat.route ? ":" + chat.route : ""}`);
        const source = JSON.stringify(chat);
        const kept = previous.get(id);
        if (kept?.source === source) {
          rows.set(id, kept);
          continue;
        }
        const thread = conversation(id, chat.title, chat.date);
        const { preview, unreadAt, alertAt } = chat;
        rows.set(id, {
          source,
          shell: {
            ...threadShellFromProjection(
              emptyProjection({ payload: thread, occurredAt: thread.updatedAt }),
            ),
            latestVisibleMessage: preview
              ? {
                  id: MessageId.make(`${thread.id}:${preview.guid}`),
                  role: "user",
                  text: preview.text,
                  updatedAt: thread.updatedAt,
                }
              : null,
            latestUserMessageAt: thread.updatedAt,
            ...(alertAt === undefined ? {} : { conversationAlertAt: DateTime.makeUnsafe(alertAt) }),
            ...(unreadAt === undefined
              ? {}
              : { conversationUnreadAt: DateTime.makeUnsafe(Math.round(unreadAt * 1000)) }),
          },
        });
      }
      const epoch = DateTime.formatIso(DateTime.makeUnsafe(0));
      const listing: Listing = {
        project: {
          id: projectId,
          title: provider.title,
          workspaceRoot: provider.root,
          defaultModelSelection: null,
          scripts: [],
          archivedAt: chats === null ? epoch : null,
          createdAt: epoch,
          updatedAt: epoch,
        },
        rows,
      };
      return [rows, [listing]] as const;
    },
  );

const chatsItem = (
  { project }: Listing,
  threads: OrchestrationV2ThreadShell[],
  removed?: ThreadId[],
): OrchestrationV2ShellStreamItem => ({
  kind: "synchronized",
  conversations: { project, threads, ...(removed ? { removed } : {}) },
});
// An alert is for a message that arrived while the client was listening, so a list sent for
// another reason carries none.
const wholeList = (listing: Listing, alerts: boolean) =>
  chatsItem(
    listing,
    Array.from(listing.rows.values(), ({ shell }) => {
      if (alerts || shell.conversationAlertAt === undefined) return shell;
      const { conversationAlertAt: _, ...quiet } = shell;
      return quiet;
    }),
  );

/**
 * A client's shell stream with the services' chats. Each whole list follows the shell's first
 * completion marker and every later snapshot, which replaces the client's rows. In between, a
 * client that asked for changes gets the chats that changed and the ones that left.
 */
const withChats =
  (services: Stream.Stream<Listing>, changesOnly: boolean) =>
  <E, R>(shell: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>) =>
    shell.pipe(
      Stream.merge(services, { haltStrategy: "left" }),
      Stream.mapAccum(
        () => ({
          ready: false,
          latest: new Map<string, Listing>(),
          sent: new Map<string, Listing>(),
        }),
        (state, event) => {
          if ("kind" in event) {
            const resend =
              event.kind === "snapshot"
                ? state.ready
                : event.kind === "synchronized" && !state.ready;
            if (!resend) return [state, [event]] as const;
            state.ready = true;
            state.sent = new Map(state.latest);
            const lists = Array.from(state.latest.values(), (listing) => wholeList(listing, false));
            return [state, [event, ...lists]] as const;
          }
          const service = event.project.id;
          state.latest.set(service, event);
          if (!state.ready) return [state, []] as const;
          const previous = state.sent.get(service);
          state.sent.set(service, event);
          if (!previous) return [state, [wholeList(event, false)]] as const;
          const changed: OrchestrationV2ThreadShell[] = [];
          for (const [id, row] of event.rows)
            if (previous.rows.get(id) !== row) changed.push(row.shell);
          const removed = Array.from(previous.rows.keys()).filter((id) => !event.rows.has(id));
          const signedOut =
            (previous.project.archivedAt === null) !== (event.project.archivedAt === null);
          if (!changed.length && !removed.length && !signedOut) return [state, []] as const;
          return [
            state,
            [
              changesOnly && !signedOut
                ? chatsItem(event, changed, removed)
                : wholeList(event, true),
            ],
          ] as const;
        },
      ),
    );

function history(
  threadId: ThreadId,
  rows: readonly (typeof Message.Type)[],
  end = 2147483647,
  more = rows.length > 80,
): OrchestrationV2ThreadHistoryPage {
  const items: OrchestrationV2ProjectedTurnItem[] = [];
  const messages: OrchestrationV2ConversationMessage[] = [];
  const batch = rows.slice(0, 80).reverse();
  const oldest = batch[0];
  const next = end - batch.length;
  for (const [index, row] of batch.entries()) {
    const attachments: Array<ChatImageAttachment | ChatFileAttachment> = [];
    const parts = [row.withdrawn ? "↩︎" : row.text];
    for (const file of row.attachments) {
      const meta = {
        id: ChatAttachmentId.make(
          typeof file.id === "string" ? file.id : `imsg-file-${row.row}-${file.id}`,
        ),
        name: file.name.trim().slice(0, 255) || "file",
        mimeType: file.mime,
        sizeBytes: file.size,
      };
      const image = { ...meta, type: "image" as const };
      const document = { ...meta, type: "file" as const };
      if (
        (file.size > 0 || typeof file.id === "string") &&
        isImage(image) &&
        !/svg/i.test(file.mime)
      )
        attachments.push(image);
      else if (isFile(document)) attachments.push(document);
      else parts.push("📎 " + file.name);
    }
    const link = row.linkPreview;
    const text = parts.filter(Boolean).join("\n") || link?.url || (attachments.length ? "" : "◌");
    const events = importedMessageEvents({
      prefix: "conversation",
      threadId,
      index: next + index,
      nativeId: row.id,
      attachments,
      participant: {
        historyKey: `${row.sortDate}:${row.row}`,
        outgoing: row.outgoing,
        sender: row.sender ?? null,
        ...(row.quote ? { quote: row.quote } : {}),
        ...(row.reactions?.length ? { reactions: row.reactions } : {}),
        ...(row.delivery ? { delivery: row.delivery } : {}),
        ...(row.effect ? { effect: row.effect } : {}),
        ...(row.service ? { service: row.service } : {}),
        ...(row.event ? { event: row.event } : {}),
        ...(row.edited ? { edited: true } : {}),
      },
      ...(link && (link.title || link.image)
        ? {
            linkPreview: {
              ...(link.title ? { title: link.title.slice(0, 512) } : {}),
              ...(link.summary ? { summary: link.summary.slice(0, 1024) } : {}),
              ...(link.image
                ? { imageId: ChatAttachmentId.make(`imsg-file-${row.row}-${link.image}`) }
                : {}),
            },
          }
        : {}),
      message: {
        role: "user",
        text,
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(Math.round(row.date * 1000))),
      },
    });
    for (const event of events) {
      if (event.type === "message.updated") messages.push(event.payload);
      if (event.type === "turn-item.updated")
        items.push({
          item: event.payload,
          position: index,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: event.payload.id,
        });
    }
  }
  const nextCursor = !more
    ? null
    : oldest
      ? `${oldest.sortDate}:${oldest.row}:${next}`
      : `${Number.MAX_SAFE_INTEGER}:0:${next}`;
  return { items, messages, snapshotSequence: 0, nextCursor, hasMoreHistory: nextCursor !== null };
}

function snapshot(
  threadId: ThreadId,
  rows: readonly (typeof Message.Type)[],
  more?: boolean,
  months = rows[0]?.months,
): OrchestrationV2ThreadStreamItem {
  const page = history(threadId, rows, undefined, more);
  const [, style, identifier] = rows[0]?.chat.split(";") ?? [];
  const addresses = style === "-" && identifier ? [identifier] : rows[0]?.addresses;
  const thread = {
    ...conversation(threadId, rows[0]?.title ?? source(threadId).model, rows[0]?.date ?? 0),
    ...(months ? { conversationMonths: months } : {}),
    ...(identifier ? { conversationIdentifier: identifier } : {}),
    ...(addresses?.length ? { conversationAddresses: addresses } : {}),
  };
  return {
    kind: "snapshot",
    snapshotSequence: 0,
    historyCursor: page.nextCursor,
    hasMoreHistory: page.hasMoreHistory,
    projection: {
      ...emptyProjection({ payload: thread, occurredAt: thread.updatedAt }),
      messages: page.messages ?? [],
      visibleTurnItems: page.items,
      turnItems: page.items.map((row) => row.item),
    },
  };
}

// The provider reads the Mac's indexed history on demand. Personal conversations never enter
// the orchestration event log, so agent history, guest links and handoffs cannot pick them up.
export const make = Effect.fnUntraced(function* (
  command: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  messenger?: Messenger,
) {
  const watch = (args: readonly string[]) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(command, args, { stdin: { stream: Stream.never }, stderr: "ignore" }),
        );
        return child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.changes);
      }),
    );
  const search = Effect.fn("AppleMessages.search")(function* (query: string, chat?: string) {
    const child = yield* spawner.spawn(
      ChildProcess.make(command, chat ? ["message-search", chat] : ["message-search"], {
        stdin: { stream: Stream.make(new TextEncoder().encode(query)) },
        stderr: "ignore",
      }),
    );
    return yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.flatMap(decodeMatches),
    );
  }, Effect.scoped);
  // Every client reads the same lists, so each service has one reader while any client listens.
  const shared = { capacity: "unbounded", replay: 1 } as const;
  const listed = new Map<string, Listing["rows"]>();
  const remember = <E, R>(lists: Stream.Stream<Listing, E, R>) =>
    Stream.tap(lists, ({ project, rows }) => Effect.sync(() => listed.set(project.id, rows)));
  const messages = yield* watch(["conversations"]).pipe(
    Stream.mapEffect((line) => decodeChats(line)),
    // The reader ends when it cannot read Messages' database.
    Stream.repeat(Schedule.spaced("15 seconds")),
    Stream.catch(() => Stream.empty),
    listings(apple),
    remember,
    Stream.share(shared),
  );
  const chats = messenger
    ? yield* messenger.list.pipe(listings(facebook), remember, Stream.share(shared))
    : undefined;
  return {
    /** When the chat's latest message came, by the list a listening client last got. */
    latestMessageAt: (id: ThreadId) =>
      listed.get(source(id).projectId)?.get(id)?.shell.latestUserMessageAt,
    messengerAlerts: messenger?.alerts,
    sendMessenger: messenger?.send,
    find: Effect.fn("AppleMessages.find")(function* (input: OrchestrationV2SearchThreadInput) {
      const chat = chatNumber(input.threadId);
      const matches = chat
        ? yield* search(input.query, chat)
        : messenger && messengerRoute(input.threadId)
          ? yield* messenger.search(input.query, input.threadId)
          : [];
      const entries = matches
        .filter((row) => row.threadId === input.threadId)
        .map((row) => ({
          entryId: `${row.threadId}:${row.guid}`,
          runId: null,
          count: row.count,
        }));
      return selectThreadSearchResult(entries, input, 0);
    }),
    search: Effect.fn("AppleMessages.searchThreads")(function* (
      input: OrchestrationV2SearchThreadsInput,
    ) {
      if (input.titlesOnly) return [];
      const matches =
        !input.projectIds || input.projectIds.includes(apple.projectId)
          ? [...(yield* search(input.query).pipe(Effect.orElseSucceed(() => [])))]
          : [];
      if (messenger && (!input.projectIds || input.projectIds.includes(facebook.projectId))) {
        matches.push(
          ...(yield* messenger.search(input.query).pipe(Effect.orElseSucceed(() => []))),
        );
      }
      return matches.map((row) => ({
        threadId: row.threadId,
        projectId: source(row.threadId).projectId,
        source: "user" as const,
        snippet: (row.snippet ?? "").slice(0, 240),
        messageId: MessageId.make(`${row.threadId}:${row.guid}`),
        messageCreatedAt: DateTime.formatIso(DateTime.makeUnsafe(Math.round(row.date * 1000))),
      }));
    }),
    withChats: (changesOnly: boolean) =>
      withChats(chats ? Stream.merge(messages, chats) : messages, changesOnly),
    thread: (id: ThreadId): Stream.Stream<OrchestrationV2ThreadStreamItem, unknown> => {
      if (messenger && messengerRoute(id))
        return messenger
          .thread(id)
          .pipe(
            Stream.flatMap(({ rows, more, months }) =>
              Stream.make(snapshot(id, rows, more, months), { kind: "synchronized" } as const),
            ),
          );
      const chat = chatNumber(id);
      if (!chat) return Stream.empty;
      return watch(["conversation", chat]).pipe(
        Stream.mapEffect((line) => decodeMessages(line)),
        Stream.flatMap((rows) =>
          Stream.make(snapshot(id, rows), { kind: "synchronized" } as const),
        ),
      );
    },
    page: Effect.fn("AppleMessages.page")(function* (
      id: ThreadId,
      cursor: string,
      target?: string,
      first = false,
    ) {
      const chat = chatNumber(id);
      const match = /^(after:)?(-?\d{1,19}):(\d{1,19}):(\d{1,10})$/.exec(cursor);
      if (!match || Number(match[4]) < 80) return yield* Effect.fail("invalid cursor");
      const prefix = `${id}:`;
      const guid = target?.startsWith(prefix) ? target.slice(prefix.length) : undefined;
      if (target !== undefined && !guid) return yield* Effect.fail("invalid message");
      const forward = !guid && (first || Boolean(match[1]));
      if (messenger && messengerRoute(id)) {
        const { rows, more } = yield* messenger.page(id, {
          date: first ? 0 : Number(match[2]),
          row: first ? 0 : Number(match[3]),
          forward,
          ...(guid ? { guid } : {}),
        });
        if (guid && !rows.some((row) => row.id === guid))
          return yield* Effect.fail("missing message");
        const page = history(id, rows, guid || forward ? undefined : Number(match[4]), more);
        return guid || forward ? { ...page, detached: true as const } : page;
      }
      if (!chat) return yield* Effect.fail("invalid cursor");
      const args = guid
        ? ["around", guid]
        : first
          ? ["-9223372036854775808", "0", "after"]
          : [match[2]!, match[3]!, ...(forward ? ["after"] : [])];
      const line = yield* watch(["conversation", chat, ...args]).pipe(
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
      const rows = yield* decodeMessages(line);
      if (guid && !rows.some((row) => row.id === guid))
        return yield* Effect.fail("missing message");
      if (forward) {
        const page = history(id, rows.slice(0, 80).reverse());
        return { ...page, detached: true as const };
      }
      const page = history(id, rows, guid ? undefined : Number(match[4]));
      return guid ? { ...page, detached: true as const } : page;
    }),
  };
});
export type AppleMessages = Effect.Success<ReturnType<typeof make>>;

/** Why the helper sent nothing, by its exit code. */
const NOT_SENT = new Map([
  [7, "Turn on Apple Messages in Clanker’s Sharing & access settings on the Mac."],
  [
    8,
    "On your Mac, allow Clanker to control Messages in System Settings → Privacy & Security → Automation.",
  ],
  [
    9,
    "This number isn’t on iMessage. To send it a text message, turn on Text Message Forwarding for this Mac in Messages settings on your iPhone.",
  ],
  [10, "Messages on the Mac can’t reach this conversation."],
  [11, "Messages on the Mac isn’t responding."],
]);

type Reply = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;
export interface ConversationAccess {
  readonly latestMessageAt?: AppleMessages["latestMessageAt"] | undefined;
  readonly messenger?: Messenger["send"] | undefined;
  readonly receipts: CommandReceiptStoreV2Shape;
  readonly recipients?: NonNullable<ClankerHelper["Service"]>["recipients"];
  readonly send: NonNullable<NonNullable<ClankerHelper["Service"]>["reply"]>;
}

export const reply = Effect.fn("AppleMessages.reply")(function* (
  input: Reply,
  access: ConversationAccess,
) {
  const target = conversationRoute(input.threadId);
  const route = messengerRoute(input.threadId);
  const messenger = route && access.messenger;
  const fresh = isNewConversation(input.threadId) && input.recipient !== undefined;
  const records = input.context?.records ?? [];
  const text = !input.attachments.length
    ? input.text
    : isAttachmentOnlyBootstrapPrompt(input.text)
      ? ""
      : replaceComposerContextReferences(input.text, (ref) =>
          records.some((record) => record.contextId === ref.contextId && record.kind === ref.kind)
            ? ""
            : ref.source,
        ).trim();
  if (
    (!fresh && !target && !messenger) ||
    (!fresh && input.recipient !== undefined && (!messenger || input.recipient !== route[2])) ||
    input.guestMessageId ||
    input.scheduledTaskId ||
    records.some(
      (record) =>
        (record.kind !== "image" && record.kind !== "file") ||
        !("attachmentId" in record) ||
        !input.attachments.some((attachment) => attachment.id === record.attachmentId),
    ) ||
    (!text.trim() && !input.attachments.length) ||
    !input.attachments.every(AttachmentClaims.attachmentIsPendingUpload)
  ) {
    return yield* new AttachmentClaims.AttachmentClaimError({
      message: "Open the original conversation and send text or uploaded files.",
    });
  }
  const { receipts, send } = access;
  const uncertain = new AttachmentClaims.AttachmentClaimError({
    message: messenger
      ? "Send unconfirmed. Check Messenger before sending again."
      : "Send unconfirmed. Check Messages on the Mac before sending again.",
  });
  // Messages has no idempotency key. A reconnect must never repeat an uncertain send.
  const receipt = {
    commandId: input.commandId,
    threadId: input.threadId,
    commandType: input.type,
    acceptedAt: yield* DateTime.now,
    resultSequence: 0,
    status: "rejected" as const,
    error: uncertain.message,
  };
  if (!(yield* receipts.insertIfAbsent(receipt).pipe(Effect.mapError(() => uncertain)))) {
    const saved = yield* receipts
      .getByCommandId(input.commandId)
      .pipe(Effect.mapError(() => uncertain));
    if (
      Option.isNone(saved) ||
      saved.value.status !== "accepted" ||
      saved.value.threadId !== input.threadId ||
      saved.value.commandType !== input.type
    )
      return yield* uncertain;
    return { sequence: saved.value.resultSequence, storedEvents: [], replayed: true as const };
  }
  const { attachmentsDir } = yield* ServerConfig;
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: input.threadId,
    attachments: input.attachments,
    relay: true,
  });
  const files = claimed.attachments.map((attachment) =>
    resolveAttachmentPath({ attachmentsDir, attachment }),
  );
  if (!files.every((file): file is string => file !== null)) {
    return yield* uncertain;
  }
  const conversationThreadId = messenger
    ? yield* messenger(
        input.threadId,
        text,
        files,
        claimed.attachments.map((a) => a.name),
        input.recipient,
      ).pipe(
        Effect.tap(() => AttachmentClaims.releaseClaimedAttachments(files)),
        Effect.mapError(() => uncertain),
      )
    : yield* send({
        ...(target
          ? { chat: Number(target[1]), route: target[2]! }
          : { recipient: input.recipient! }),
        text,
        files,
      }).pipe(
        Effect.tap(() => AttachmentClaims.releaseClaimedAttachments(files)),
        Effect.mapError((error) => {
          const reason = "exitCode" in error && NOT_SENT.get(error.exitCode ?? -1);
          return reason
            ? new AttachmentClaims.AttachmentClaimError({ message: `Message not sent. ${reason}` })
            : uncertain;
        }),
      );
  yield* receipts
    .upsert({ ...receipt, status: "accepted", error: null })
    .pipe(Effect.mapError(() => uncertain));
  return {
    sequence: 0,
    storedEvents: [],
    ...(conversationThreadId ? { conversationThreadId } : {}),
  };
});
