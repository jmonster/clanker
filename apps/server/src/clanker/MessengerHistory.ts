import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { MESSENGER_PROJECT_ID } from "@t3tools/contracts/orchestrationV2";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeMedia = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        slot: Schema.Number,
        kind: Schema.String,
        name: Schema.String,
        mime: Schema.String,
        link: Schema.String,
      }),
    ),
  ),
);
const decodeReactions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const types: Record<string, string> = {
  image: "image/jpeg",
  gif: "image/gif",
  sticker: "image/webp",
  video: "video/mp4",
  audio: "audio/mp4",
  file: "application/octet-stream",
};
interface Row {
  id: string;
  row: number;
  timestamp: number;
  sender: string;
  sender_id: string;
  text: string;
  quote: string | null;
  reactions: string;
  media: string;
  is_edited: number;
  is_unsent: number;
  status: string;
  readThrough: number | null;
}
export type Position = { date: number; row: number; forward: boolean; guid?: string };

// The native client owns the only copy. Open it after the first login, on a read-only worker.
export const make = Effect.fnUntraced(function* (directory: string) {
  const scope = yield* Effect.scope;
  const database = yield* Effect.cached(
    Layer.buildWithScope(
      Sqlite.layer({
        filename: directory + "/app.db",
        readonly: true,
        writerWorker: true,
      }),
      scope,
    ).pipe(Effect.map((ctx) => Context.get(ctx, SqlClient.SqlClient))),
  );
  const rows = Effect.fn("MessengerHistory.rows")(function* (
    owner: string,
    chat: string,
    position?: Position,
  ) {
    const sql = yield* database;
    const window = (date: number, row: number, forward: boolean, limit: number) => sql<Row>`
      SELECT m.rowid AS row,m.id,m.timestamp,m.sender_id,coalesce(nullif(c.name,''),m.sender_id) AS sender,
        m.text,m.is_edited,m.is_unsent,m.status,
        (SELECT max(read_watermark) FROM participants WHERE thread_id=${chat} AND user_id<>${owner}) AS readThrough,
        json_extract(nullif(m.reply_to,''),'$.text') AS quote,
        (SELECT json_group_array(emoji) FROM reactions WHERE message_id=m.id) AS reactions,
        (SELECT json_group_array(json_object('slot',a.key,'kind',a.value->>'kind',
          'name',coalesce(a.value->>'filename',a.value->>'title',''),'mime',coalesce(a.value->>'mimeType',''),
          'link',CASE WHEN a.value->>'kind'='link' THEN coalesce(a.value->>'url','') ELSE '' END))
          FROM json_each(m.attachments) a) AS media
      FROM messages m LEFT JOIN contacts c ON c.id=m.sender_id
      WHERE m.thread_id=${chat} AND (SELECT json_extract(value,'$.id') FROM kv WHERE key='account')=${owner}
        AND (m.timestamp,m.rowid) ${forward ? sql`>` : sql`<`} (${date},${row})
      ORDER BY ${forward ? sql`m.timestamp,m.rowid` : sql`m.timestamp DESC,m.rowid DESC`} LIMIT ${limit}`;
    if (position?.guid) {
      const [hit] = yield* sql<{
        timestamp: number;
        row: number;
      }>`SELECT timestamp,rowid AS row FROM messages
        WHERE thread_id=${chat} AND id=${position.guid}`;
      if (!hit) return yield* Effect.fail("missing message");
      const newer = yield* window(hit.timestamp, hit.row, true, 39);
      return [...newer]
        .reverse()
        .concat(yield* window(hit.timestamp, hit.row + 1, false, 81 - newer.length));
    }
    return yield* window(
      position?.date ?? Number.MAX_SAFE_INTEGER,
      position?.row ?? 0,
      position?.forward ?? false,
      81,
    );
  });
  return {
    rows,
    contacts: Effect.fn("MessengerHistory.contacts")(function* (
      owner: string,
      query: string,
      exact = false,
    ) {
      const sql = yield* database;
      return yield* sql<{ id: string; name: string }>`
        SELECT c.id,c.name FROM contacts c
        WHERE c.name<>'' AND c.id<>${owner}
          AND (SELECT json_extract(value,'$.id') FROM kv WHERE key='account')=${owner}
          AND ${exact ? sql`c.id=${query}` : sql`instr(lower(c.name),lower(${query})) > 0`}
          AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.id=c.id AND t.last_activity>0)
        ORDER BY c.name COLLATE NOCASE LIMIT 50`;
    }),
    months: Effect.fn("MessengerHistory.months")(function* (owner: string, chat: string) {
      const sql = yield* database;
      return yield* sql<{ guid: string; date: number; activity: number }>`
        SELECT id AS guid, min(timestamp)/1000.0 AS date,count(*) AS activity FROM messages
        WHERE thread_id=${chat} AND (SELECT json_extract(value,'$.id') FROM kv WHERE key='account')=${owner}
        GROUP BY strftime('%Y-%m',timestamp/1000,'unixepoch') ORDER BY date`;
    }),
    search: Effect.fn("MessengerHistory.search")(function* (
      owner: string,
      query: string,
      chat?: string,
    ) {
      const sql = yield* database;
      const term = query.trim();
      if (!term) return [];
      const matches = yield* sql<{
        chat: string;
        guid: string;
        date: number;
        count: number;
        snippet: string;
      }>`
        SELECT thread_id AS chat,id AS guid,${chat ? sql`timestamp` : sql`max(timestamp)`}/1000.0 AS date,
          (length(text)-length(replace(lower(text),lower(${term}),'')))/length(${term}) AS count,
          substr(text,max(1,instr(lower(text),lower(${term}))-48),240) AS snippet
        FROM messages WHERE is_unsent=0 AND instr(lower(text),lower(${term}))>0
          AND (SELECT json_extract(value,'$.id') FROM kv WHERE key='account')=${owner}
          ${
            chat
              ? sql`AND thread_id=${chat} ORDER BY timestamp,rowid`
              : sql`AND thread_id IN (SELECT id FROM threads WHERE folder IN ('','inbox','e2ee_cutover'))
                GROUP BY thread_id ORDER BY date DESC LIMIT 50`
          }`;
      return matches.map((match) => ({
        ...match,
        threadId: ThreadId.make(`${MESSENGER_PROJECT_ID}:${owner}:${match.chat}`),
      }));
    }),
    attachment: Effect.fn("MessengerHistory.attachment")(function* (
      owner: string,
      chat: string,
      row: number,
      date: number,
      slot: number,
    ) {
      const sql = yield* database;
      const [result] = yield* sql<{ messageID: string; attachmentID: string }>`
        SELECT m.id AS messageID, a.value->>'id' AS attachmentID FROM messages m,json_each(m.attachments) a
        WHERE m.rowid=${row} AND m.thread_id=${chat} AND m.timestamp=${date} AND a.key=${slot}
          AND m.is_unsent=0 AND (SELECT json_extract(value,'$.id') FROM kv WHERE key='account')=${owner}`;
      if (!result?.attachmentID) return yield* Effect.fail("missing attachment");
      return result;
    }),
  };
});

export const message = Effect.fnUntraced(function* (
  owner: string,
  chat: string,
  title: string,
  m: Row,
) {
  const parts = [m.text];
  const attachments = [];
  if (!m.is_unsent) {
    for (const file of yield* decodeMedia(m.media)) {
      if (!Object.hasOwn(types, file.kind)) {
        if (file.link && !m.text.includes(file.link)) parts.push(file.link);
        else if (!m.text && file.name) parts.push(file.name);
        continue;
      }
      const mime = file.mime.split(";")[0] || types[file.kind]!;
      attachments.push({
        id: `fb-file-${owner}-${chat}-${m.row}-${m.timestamp}-${file.slot}`,
        name: file.name || file.kind,
        mime,
        size: 0,
      });
    }
  }
  const delivery: "failed" | "pending" | "read" | "sent" =
    m.status === "failed" || m.status === "pending"
      ? m.status
      : (m.readThrough ?? 0) >= m.timestamp
        ? "read"
        : "sent";
  return {
    ...(!m.is_unsent && m.sender_id === owner ? { delivery } : {}),
    id: m.id,
    row: m.row,
    sortDate: String(m.timestamp),
    chat,
    title,
    date: m.timestamp / 1000,
    outgoing: m.sender_id === owner,
    withdrawn: !!m.is_unsent,
    sender: m.sender,
    text: parts.filter(Boolean).join("\n"),
    ...(!m.is_unsent && m.quote ? { quote: m.quote } : {}),
    reactions: yield* decodeReactions(m.reactions),
    edited: !!m.is_edited,
    attachments,
  };
});
