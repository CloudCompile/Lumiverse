import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeDatabase, getDb, initDatabase } from "../db/connection";
import {
  compressStoredBreakdowns,
  decodeBreakdownPayload,
  encodeBreakdownPayload,
  getBreakdown,
  storeBreakdown,
} from "./breakdown.service";

function initBreakdownTestDb(): void {
  closeDatabase();
  const db = initDatabase(":memory:");
  db.run(`CREATE TABLE message_breakdowns (
    message_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    data NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    user_id TEXT
  )`);
}

const bigPayload = {
  entries: [{ content: "world book entry text ".repeat(400) }],
  messages: [{ role: "user", content: "hello".repeat(200) }],
  totalTokens: 4321,
};

describe("breakdown payload storage", () => {
  beforeEach(initBreakdownTestDb);
  afterEach(() => closeDatabase());

  test("stores a large breakdown as a BLOB and reads it back intact", () => {
    storeBreakdown("u1", "m1", "c1", bigPayload);
    const row = getDb().query("SELECT data, typeof(data) AS kind FROM message_breakdowns WHERE message_id = 'm1'").get() as any;
    expect(row.kind).toBe("blob");
    expect(getBreakdown("u1", "m1")).toEqual(bigPayload);
  });

  test("keeps a small breakdown as plain JSON text", () => {
    const small = { totalTokens: 3 };
    storeBreakdown("u1", "m2", "c1", small);
    const row = getDb().query("SELECT data, typeof(data) AS kind FROM message_breakdowns WHERE message_id = 'm2'").get() as any;
    expect(row.kind).toBe("text");
    expect(row.data).toBe(JSON.stringify(small));
    expect(getBreakdown("u1", "m2")).toEqual(small);
  });

  test("reads a legacy text row written before compression existed", () => {
    getDb()
      .query("INSERT INTO message_breakdowns (message_id, chat_id, user_id, data) VALUES (?, ?, ?, ?)")
      .run("legacy", "c1", "u1", JSON.stringify(bigPayload));
    expect(getBreakdown("u1", "legacy")).toEqual(bigPayload);
  });

  test("returns null for rows that were never valid JSON", () => {
    storeBreakdown("u1", "m3", "c1", "invalid JSON");
    expect(getBreakdown("u1", "m3")).toBeNull();
  });

  test("rejects a blob it cannot inflate instead of throwing", () => {
    getDb()
      .query("INSERT INTO message_breakdowns (message_id, chat_id, user_id, data) VALUES (?, ?, ?, ?)")
      .run("garbage", "c1", "u1", new Uint8Array([1, 2, 3, 4]));
    expect(getBreakdown("u1", "garbage")).toBeNull();
  });

  test("update replaces a stored payload in either direction", () => {
    storeBreakdown("u1", "m4", "c1", bigPayload);
    storeBreakdown("u1", "m4", "c1", { totalTokens: 9 });
    expect(getBreakdown("u1", "m4")).toEqual({ totalTokens: 9 });
    storeBreakdown("u1", "m4", "c1", bigPayload);
    expect(getBreakdown("u1", "m4")).toEqual(bigPayload);
  });

  test("encodes only payloads above the compression threshold", () => {
    expect(typeof encodeBreakdownPayload("{}")).toBe("string");
    expect(encodeBreakdownPayload(JSON.stringify(bigPayload))).toBeInstanceOf(Uint8Array);
    expect(decodeBreakdownPayload(encodeBreakdownPayload(JSON.stringify(bigPayload)))).toBe(JSON.stringify(bigPayload));
  });
});

describe("legacy breakdown compression", () => {
  beforeEach(initBreakdownTestDb);
  afterEach(() => closeDatabase());

  function insertLegacy(messageId: string, payload: string): void {
    getDb()
      .query("INSERT INTO message_breakdowns (message_id, chat_id, user_id, data) VALUES (?, ?, ?, ?)")
      .run(messageId, "c1", "u1", payload);
  }

  test("compresses legacy text rows and shrinks the payload", () => {
    const json = JSON.stringify(bigPayload);
    insertLegacy("a", json);
    insertLegacy("b", json);

    const result = compressStoredBreakdowns(getDb(), 100);
    expect(result.scanned).toBe(2);
    expect(result.compressed).toBe(2);
    expect(result.bytesAfter).toBeLessThan(result.bytesBefore);

    const kinds = getDb().query("SELECT typeof(data) AS kind FROM message_breakdowns ORDER BY message_id").all() as any[];
    expect(kinds.map((row) => row.kind)).toEqual(["blob", "blob"]);
    expect(getBreakdown("u1", "a")).toEqual(bigPayload);
  });

  test("is idempotent and leaves unreadable legacy rows alone", () => {
    insertLegacy("keep", JSON.stringify(bigPayload));
    insertLegacy("broken", "not json at all".padEnd(5000, " "));

    expect(compressStoredBreakdowns(getDb(), 100).compressed).toBe(1);
    expect(compressStoredBreakdowns(getDb(), 100)).toMatchObject({ scanned: 0, compressed: 0 });

    const broken = getDb().query("SELECT data, typeof(data) AS kind FROM message_breakdowns WHERE message_id = 'broken'").get() as any;
    expect(broken.kind).toBe("text");
  });

  test("honours the batch size", () => {
    for (const id of ["a", "b", "c"]) insertLegacy(id, JSON.stringify(bigPayload));
    expect(compressStoredBreakdowns(getDb(), 2).scanned).toBe(2);
    expect(compressStoredBreakdowns(getDb(), 2).scanned).toBe(1);
  });
});
