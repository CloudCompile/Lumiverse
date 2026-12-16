import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archiveCorruptDatabase,
  checkDatabaseIntegrity,
  deleteStaleMessageBreakdowns,
  healCorruptDatabase,
  runDatabaseMaintenance,
  runStartupDatabaseMaintenance,
} from "./maintenance";

const temporaryDirectories: string[] = [];

function createBreakdownDatabase(path = ":memory:"): Database {
  const db = new Database(path);
  db.run(`CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL
  )`);
  db.run(`CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    index_in_chat INTEGER NOT NULL
  )`);
  db.run(`CREATE TABLE message_breakdowns (
    message_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    user_id TEXT,
    data TEXT NOT NULL
  )`);
  return db;
}

function insertChat(db: Database, id: string, userId = "u1"): void {
  db.query("INSERT INTO chats (id, user_id) VALUES (?, ?)").run(id, userId);
}

function insertMessage(db: Database, id: string, chatId: string, index: number): void {
  db.query("INSERT INTO messages (id, chat_id, index_in_chat) VALUES (?, ?, ?)").run(id, chatId, index);
}

function insertBreakdown(
  db: Database,
  messageId: string,
  chatId: string,
  marker = messageId,
  userId: string | null = "u1",
): void {
  db.query(
    "INSERT INTO message_breakdowns (message_id, chat_id, user_id, data) VALUES (?, ?, ?, ?)",
  ).run(messageId, chatId, userId, JSON.stringify({ marker }));
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("stale message-breakdown cleanup", () => {
  test("removes true orphans and mismatches without pruning live gap snapshots", () => {
    const db = createBreakdownDatabase();

    insertChat(db, "gap-chat");
    insertMessage(db, "gap-before", "gap-chat", 0);
    insertMessage(db, "gap-after", "gap-chat", 2);
    insertBreakdown(db, "gap-before", "gap-chat");
    insertBreakdown(db, "deleted-message", "gap-chat", "direct-orphan");
    insertBreakdown(db, "gap-after", "gap-chat", "embedded-deleted-content");

    insertChat(db, "deleted-chat");
    insertMessage(db, "deleted-chat-message", "deleted-chat", 0);
    insertBreakdown(db, "deleted-chat-message", "deleted-chat");
    db.query("DELETE FROM messages WHERE chat_id = ?").run("deleted-chat");
    db.query("DELETE FROM chats WHERE id = ?").run("deleted-chat");

    insertChat(db, "keep-chat", "u2");
    insertMessage(db, "keep-zero", "keep-chat", 0);
    insertMessage(db, "keep-one", "keep-chat", 1);
    insertBreakdown(db, "keep-zero", "keep-chat", "keep-zero", "u2");
    insertBreakdown(db, "keep-one", "keep-chat", "keep-one", "u2");

    insertChat(db, "mismatch-chat");
    insertMessage(db, "mismatch-message", "mismatch-chat", 0);
    insertBreakdown(db, "mismatch-message", "mismatch-chat", "wrong-owner", "u2");

    expect(deleteStaleMessageBreakdowns(db)).toBe(3);
    expect(
      db.query("SELECT message_id FROM message_breakdowns ORDER BY message_id").all(),
    ).toEqual([
      { message_id: "gap-after" },
      { message_id: "gap-before" },
      { message_id: "keep-one" },
      { message_id: "keep-zero" },
    ]);
    expect(deleteStaleMessageBreakdowns(db)).toBe(0);

    db.close();
  });

  test("VACUUM purges a legacy marker from the database file", () => {
    const directory = mkdtempSync(join(tmpdir(), "lumiverse-breakdown-vacuum-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "test.db");
    const marker = "legacy-deleted-message-private-marker";
    const db = createBreakdownDatabase(path);

    insertChat(db, "chat");
    insertMessage(db, "message", "chat", 0);
    insertBreakdown(db, "message", "chat", marker);
    db.query("DELETE FROM messages WHERE id = ?").run("message");

    const result = runDatabaseMaintenance(db, {
      dbPath: path,
      optimize: false,
      vacuum: true,
    });
    db.close();

    expect(result.vacuumed).toBe(true);
    expect(result.staleBreakdownsDeleted).toBe(1);
    expect(readFileSync(path).includes(Buffer.from(marker))).toBe(false);
  });

  test("the one-time cleanup plus VACUUM purges content embedded after a deletion gap", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lumiverse-breakdown-gap-vacuum-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "test.db");
    const marker = "legacy-message-embedded-in-later-prompt";
    const db = createBreakdownDatabase(path);

    insertChat(db, "chat");
    insertMessage(db, "before-gap", "chat", 0);
    insertMessage(db, "after-gap", "chat", 2);
    insertBreakdown(db, "after-gap", "chat", marker);

    const migration = await Bun.file(
      `${import.meta.dir}/migrations/114_cleanup_stale_message_breakdowns.sql`,
    ).text();
    db.run(migration);
    expect(db.query("SELECT 1 FROM message_breakdowns").get()).toBeNull();

    const result = runDatabaseMaintenance(db, {
      dbPath: path,
      optimize: false,
      vacuum: true,
    });
    db.close();

    expect(result.vacuumed).toBe(true);
    expect(result.staleBreakdownsDeleted).toBe(0);
    expect(readFileSync(path).includes(Buffer.from(marker))).toBe(false);
  });
});

describe("damaged database recovery", () => {
  function seedFileDatabase(path: string): void {
    const db = createBreakdownDatabase(path);
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = OFF");
    const seed = db.transaction(() => {
      for (let index = 0; index < 200; index++) {
        insertChat(db, `chat-${index}`);
        insertMessage(db, `message-${index}`, `chat-${index}`, 0);
        insertBreakdown(db, `message-${index}`, `chat-${index}`, `payload-${index}-`.repeat(200));
      }
    });
    seed();
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
  }

  /** Zero every page after the header so structural checks must fail. */
  function shredPages(path: string): void {
    const bytes = readFileSync(path);
    bytes.fill(0x5a, 4096);
    writeFileSync(path, bytes);
  }

  test("detects a shredded image and preserves a copy before repair", () => {
    const directory = mkdtempSync(join(tmpdir(), "lumiverse-recovery-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "damaged.db");
    seedFileDatabase(path);
    shredPages(path);

    const db = new Database(path);
    const report = checkDatabaseIntegrity(db, "quick");
    expect(report.ok).toBe(false);

    healCorruptDatabase(db, path);
    db.close();

    const archives = readdirSync(directory)
      .filter((name) => name.startsWith("damaged.db.corrupt-") && !/-(wal|shm)$/.test(name));
    expect(archives.length).toBe(1);
    expect(readFileSync(join(directory, archives[0])).length).toBe(readFileSync(path).length);
  });

  test("archives once per incident, and again for damage found later", () => {
    const directory = mkdtempSync(join(tmpdir(), "lumiverse-rearchive-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "repeat.db");
    seedFileDatabase(path);

    const realNow = Date.now;
    let clock = realNow();
    const nowSpy = spyOn(Date, "now").mockImplementation(() => clock);
    try {
      expect(archiveCorruptDatabase(path)).not.toBeNull();
      expect(archiveCorruptDatabase(path)).toBeNull();
      // A separate incident, minutes later, deserves its own copy.
      clock += 5 * 60 * 1000;
      expect(archiveCorruptDatabase(path)).not.toBeNull();
    } finally {
      nowSpy.mockRestore();
    }

    const archives = readdirSync(directory)
      .filter((name) => name.startsWith("repeat.db.corrupt-") && !/-(wal|shm)$/.test(name));
    expect(archives.length).toBe(2);
  });

  test("reports a healthy database as intact", () => {
    const directory = mkdtempSync(join(tmpdir(), "lumiverse-recovery-ok-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "healthy.db");
    seedFileDatabase(path);

    const db = new Database(path);
    expect(checkDatabaseIntegrity(db, "quick")).toEqual({ check: "quick", ok: true, messages: ["ok"] });
    db.close();
  });

  test("startup maintenance records an integrity failure instead of silently continuing", () => {
    const directory = mkdtempSync(join(tmpdir(), "lumiverse-startup-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "damaged.db");
    seedFileDatabase(path);
    shredPages(path);

    const db = new Database(path);
    const original = process.env.LUMIVERSE_DB_STARTUP_INTEGRITY_CHECK;
    try {
      process.env.LUMIVERSE_DB_STARTUP_INTEGRITY_CHECK = "quick";
      // An image shredded past repair must fail loudly, after the damaged file
      // has been copied aside so it can still be salvaged or restored.
      expect(() => runStartupDatabaseMaintenance(db, path, null)).toThrow();
    } finally {
      if (original === undefined) delete process.env.LUMIVERSE_DB_STARTUP_INTEGRITY_CHECK;
      else process.env.LUMIVERSE_DB_STARTUP_INTEGRITY_CHECK = original;
      db.close();
    }
    expect(readdirSync(directory).some((name) => name.startsWith("damaged.db.corrupt-"))).toBe(true);
  });
});
