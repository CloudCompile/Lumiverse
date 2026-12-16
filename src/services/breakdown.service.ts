import { deflateSync, inflateSync } from "node:zlib";
import type { Database } from "bun:sqlite";
import { getDb } from "../db/connection";

/**
 * Prompt snapshots are large (tens to hundreds of KiB of chat history and
 * activated world-book text) written once per generated message and read only
 * when a client asks for a token breakdown. They reached 58% of a production
 * database, which inflated every WAL checkpoint, backup and integrity check.
 *
 * Payloads are therefore stored deflated as BLOBs. `data` keeps its TEXT
 * column affinity, so a stored string stays text and a stored blob stays a
 * blob: rows written before this change keep working and are compressed in
 * place by `scripts/compress-message-breakdowns.ts`.
 */
const COMPRESS_MIN_BYTES = 4 * 1024;
const COMPRESS_LEVEL = 4;

export type StoredBreakdown = string | Uint8Array;

/** Encodes a breakdown for storage, compressing only when it is worth it. */
export function encodeBreakdownPayload(json: string): StoredBreakdown {
  if (json.length < COMPRESS_MIN_BYTES) return json;
  return deflateSync(Buffer.from(json, "utf8"), { level: COMPRESS_LEVEL });
}

/**
 * Returns the JSON text for a stored breakdown payload. Returns null for
 * payloads that are unreadable (a legacy row that was never valid JSON, or a
 * blob this build cannot inflate) so callers keep their existing null path.
 */
export function decodeBreakdownPayload(stored: unknown): string | null {
  if (typeof stored === "string") return stored;
  if (stored instanceof Uint8Array) {
    try {
      return inflateSync(stored).toString("utf8");
    } catch (err) {
      console.warn("[breakdown] failed to inflate stored payload:", err);
      return null;
    }
  }
  return null;
}

export function storeBreakdown(userId: string, messageId: string, chatId: string, data: any): void {
  const db = getDb();
  const json = typeof data === "string" ? data : JSON.stringify(data);
  // A TEXT-affinity column stores a bound blob as a blob, so both payload
  // shapes round-trip through the same statement.
  db.query(
    `INSERT INTO message_breakdowns (message_id, chat_id, user_id, data)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET data = excluded.data, chat_id = excluded.chat_id, user_id = excluded.user_id`,
  ).run(messageId, chatId, userId, encodeBreakdownPayload(json));
}

export function getBreakdown(userId: string, messageId: string): any | null {
  const db = getDb();
  const row = db.query("SELECT data FROM message_breakdowns WHERE message_id = ? AND user_id = ?").get(messageId, userId) as any;
  if (!row) return null;
  const json = decodeBreakdownPayload(row.data);
  if (json == null) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function deleteBreakdownsForChat(userId: string, chatId: string): void {
  const db = getDb();
  db.run("DELETE FROM message_breakdowns WHERE chat_id = ? AND user_id = ?", [chatId, userId]);
}

export function deleteBreakdownForMessage(userId: string, messageId: string): void {
  const db = getDb();
  db.run("DELETE FROM message_breakdowns WHERE message_id = ? AND user_id = ?", [messageId, userId]);
}

/**
 * A breakdown stores the prompt history used to generate its message. Removing
 * an earlier message therefore invalidates every later breakdown in the chat,
 * even when those later messages remain visible.
 */
export function deleteBreakdownsAfterMessage(
  userId: string,
  chatId: string,
  messageIndex: number,
): void {
  const db = getDb();
  db.run(
    `DELETE FROM message_breakdowns
     WHERE user_id = ?
       AND message_id IN (
         SELECT id FROM messages
         WHERE chat_id = ? AND index_in_chat > ?
       )`,
    [userId, chatId, messageIndex],
  );
}

export interface BreakdownCompressionResult {
  scanned: number;
  compressed: number;
  bytesBefore: number;
  bytesAfter: number;
}

/**
 * Compresses legacy TEXT breakdown rows in place, one bounded batch per call so
 * a large table does not hold the writer for long. Returns scanned=0 once every
 * eligible row has been converted.
 */
export function compressStoredBreakdowns(db: Database, batchSize = 200): BreakdownCompressionResult {
  const rows = db.query(
    `SELECT message_id, data FROM message_breakdowns
     WHERE typeof(data) = 'text' AND length(data) >= ? AND json_valid(data)
     ORDER BY message_id
     LIMIT ?`,
  ).all(COMPRESS_MIN_BYTES, batchSize) as Array<{ message_id: string; data: string }>;

  const result: BreakdownCompressionResult = { scanned: rows.length, compressed: 0, bytesBefore: 0, bytesAfter: 0 };
  if (rows.length === 0) return result;

  const update = db.query("UPDATE message_breakdowns SET data = ? WHERE message_id = ? AND typeof(data) = 'text'");
  const apply = db.transaction((batch: typeof rows) => {
    for (const row of batch) {
      const packed = encodeBreakdownPayload(row.data) as Uint8Array;
      if (typeof packed === "string") continue;
      const changes = update.run(packed, row.message_id).changes;
      if (changes > 0) {
        result.compressed++;
        result.bytesBefore += row.data.length;
        result.bytesAfter += packed.byteLength;
      }
    }
  });
  apply(rows);
  return result;
}
