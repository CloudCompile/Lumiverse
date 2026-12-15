/**
 * Benchmark for the startup schema reconciliation in src/db/schema-objects.ts.
 * Never opens an application database.
 *
 *   bun --no-env-file scripts/bench-schema-reconciliation.ts [rows] [iterations]
 *
 * Replays the real src/db/baseline.sql into a disposable SQLite file, fills it
 * with deterministic synthetic rows, then drops every declared index and trigger
 * to reproduce a drifted database. It times the hot list queries before the
 * repair, runs reconciliation, and times the same queries afterwards, so the
 * numbers a reviewer sees come from the shipped DDL rather than a fixture.
 *
 * Defaults: 20000 chats / 20000 characters / 200000 messages, 200 iterations.
 * Prints JSON; the temp database is deleted on exit.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { parseDeclaredSchemaObjects, reconcileSchemaObjects } from "../src/db/schema-objects";

const rows = Number(process.argv[2] ?? 20000);
const iterations = Number(process.argv[3] ?? 200);
const CHATS_PER_RUN = 30;
const CHARACTERS_PER_RUN = 60;
const MESSAGES_PER_RUN = 50;

const queries = {
  "chats list": {
    sql: "SELECT id FROM chats WHERE user_id = ? ORDER BY updated_at DESC LIMIT 30",
    binds: () => ["bench-user"],
  },
  "characters list": {
    sql: "SELECT id FROM characters WHERE user_id = ? ORDER BY updated_at DESC LIMIT 60",
    binds: () => ["bench-user"],
  },
  "messages in chat": {
    sql: "SELECT id FROM messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT 50",
    binds: () => ["chat-0"],
  },
} as const;

const baselineSql = readFileSync(new URL("../src/db/baseline.sql", import.meta.url), "utf8");
const declared = parseDeclaredSchemaObjects(baselineSql);

// bun caches prepared statements per connection, and a cached read of
// sqlite_master makes a later DROP/CREATE fail with SQLITE_LOCKED. Reconnecting
// clears that cache, so every phase that changes the schema starts fresh.
const reconnect = () => {
  db.close();
  db = new Database(databasePath);
};

let seed = 42;
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

function timeQuery(db: Database, sql: string, binds: string[]): number {
  for (let index = 0; index < 20; index++) db.query(sql).all(...binds);
  const started = performance.now();
  for (let index = 0; index < iterations; index++) db.query(sql).all(...binds);
  return (performance.now() - started) / iterations;
}

const directory = mkdtempSync(join(tmpdir(), "lumiverse-bench-"));
const databasePath = join(directory, "bench.db");
let db = new Database(databasePath);
db.exec(baselineSql);

const insertChat = db.prepare(
  "INSERT INTO chats (id, name, metadata, created_at, updated_at, user_id) VALUES (?, ?, '{}', ?, ?, ?)",
);
const insertCharacter = db.prepare(
  "INSERT INTO characters (id, name, description, tags, created_at, updated_at, user_id) VALUES (?, ?, '', '[]', ?, ?, ?)",
);
const insertMessage = db.prepare(
  "INSERT INTO messages (id, chat_id, index_in_chat, is_user, name, content, send_date, created_at) VALUES (?, ?, ?, 0, 'Bench', 'x', ?, ?)",
);

const now = Math.floor(Date.now() / 1000);
db.transaction(() => {
  for (let index = 0; index < rows; index++) {
    insertChat.run(`chat-${index}`, `Chat ${index}`, now - index, now - Math.floor(random() * 86400), "bench-user");
    insertCharacter.run(`char-${index}`, `Character ${index}`, now - index, now - Math.floor(random() * 86400), "bench-user");
  }
  const messagesPerChat = Math.max(1, Math.round((rows * 10) / Math.max(1, rows)));
  for (let chat = 0; chat < rows; chat++) {
    for (let index = 0; index < messagesPerChat; index++) {
      insertMessage.run(`msg-${chat}-${index}`, `chat-${chat}`, index, now - index, now - index);
    }
  }
})();

insertChat.finalize();
insertCharacter.finalize();
insertMessage.finalize();
reconnect();

const countsOf = () =>
  Object.fromEntries(
    db.query("SELECT type, count(*) n FROM sqlite_master WHERE type IN ('index','trigger') GROUP BY type")
      .all().map((row: any) => [row.type, row.n]),
  );
const plansOf = () =>
  Object.fromEntries(
    Object.entries(queries).map(([name, query]) => [
      name,
      db.query(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.binds()).map((row: any) => row.detail).join(" | "),
    ]),
  );
const timingsOf = () =>
  Object.fromEntries(
    Object.entries(queries).map(([name, query]) => [name, timeQuery(db, query.sql, [...query.binds()])]),
  );

const beforeCounts = countsOf();

// Reproduce the drift: every declared object disappears while the tables stay.
reconnect();
db.transaction(() => {
  for (const object of declared) {
    db.run(`DROP ${object.kind === "index" ? "INDEX" : "TRIGGER"} IF EXISTS "${object.name}"`);
  }
})();
// Plans and timings are captured in the drifted state: that is the "before".
const drifted = countsOf();
const planBefore = plansOf();
const before = timingsOf();

reconnect();
const result = reconcileSchemaObjects(db, baselineSql);
const after = Object.fromEntries(
  Object.entries(queries).map(([name, query]) => [name, timeQuery(db, query.sql, [...query.binds()])]),
);
const planAfter = plansOf();
const reconciledCounts = countsOf();

const rowsTotal = {
  chats: (db.query("SELECT count(*) n FROM chats").get() as any).n,
  characters: (db.query("SELECT count(*) n FROM characters").get() as any).n,
  messages: (db.query("SELECT count(*) n FROM messages").get() as any).n,
};

db.close();
rmSync(directory, { recursive: true, force: true });

const summary = {
  rows: rowsTotal,
  iterations,
  declared: result.declared,
  repaired: result.repaired.length,
  failed: result.failed.length,
  repairMs: Math.round(result.durationMs),
  objects: { fresh: beforeCounts, drifted, reconciled: reconciledCounts },
  queries: Object.fromEntries(
    Object.keys(queries).map((name) => [
      name,
      {
        beforeMs: +before[name]!.toFixed(4),
        afterMs: +after[name]!.toFixed(4),
        speedup: +(before[name]! / after[name]!).toFixed(2),
        planBefore: planBefore[name],
        planAfter: planAfter[name],
      },
    ]),
  ),
};

console.log(JSON.stringify(summary, null, 1));
if (!existsSync(databasePath)) console.error(`(temp database removed)`);
