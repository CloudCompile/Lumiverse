/**
 * Database throughput and integrity benchmark.
 *
 * Runs against a throwaway copy of a database so the source file is never
 * modified:
 *
 *   bun run bench:db --db /path/to/lumiverse.db
 *   bun run bench:db --db ... --autocheckpoint 500 --cache-mib 64
 *
 * Reports the numbers that matter for this app: write tail latency (the part
 * users feel), WAL growth and checkpoint cost, hot read paths, and the time
 * integrity/backup operations take at the current size.
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
function option(name: string, fallback?: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index >= 0 && args[index + 1] && !args[index + 1].startsWith("--")) return args[index + 1];
  return fallback;
}

const source = option("db");
if (!source || !existsSync(source)) {
  console.error("Usage: bun run bench:db --db <path to lumiverse.db> [--autocheckpoint 500] [--cache-mib 64] [--writes 50]");
  process.exit(1);
}

const autocheckpoint = Number(option("autocheckpoint", "500"));
const cacheMiB = Number(option("cache-mib", "64"));
const writeCount = Number(option("writes", "50"));
const mmapMiB = Number(option("mmap-mib", "0"));

const workDir = mkdtempSync(join(tmpdir(), "lumiverse-bench-"));
const workPath = join(workDir, "bench.db");
copyFileSync(source, workPath);

const now = () => performance.now();
const sizeOf = (path: string) => (existsSync(path) ? statSync(path).size : 0);
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
};
const mib = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MiB`;

function open(): Database {
  const db = new Database(workPath);
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA synchronous = NORMAL");
  db.run(`PRAGMA cache_size = ${-Math.floor(cacheMiB * 1024)}`);
  db.run("PRAGMA temp_store = MEMORY");
  db.run(`PRAGMA mmap_size = ${mmapMiB * 1024 * 1024}`);
  db.run(`PRAGMA wal_autocheckpoint = ${autocheckpoint}`);
  db.run("PRAGMA journal_size_limit = 67108864");
  return db;
}

const BREAKDOWN_PAYLOAD = JSON.stringify({
  entries: [{ content: "Activated world book text. ".repeat(900) }],
  messages: Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 ? "assistant" : "user",
    content: "Chat turn body. ".repeat(90),
  })),
  totalTokens: 48_000,
  maxContext: 200_000,
  model: "benchmark",
  provider: "custom",
});

const db = open();
const pageCount = (db.query("PRAGMA page_count").get() as any).page_count as number;
const pageSize = (db.query("PRAGMA page_size").get() as any).page_size as number;
const freelist = (db.query("PRAGMA freelist_count").get() as any).freelist_count as number;
console.log(`database   ${mib(sizeOf(workPath))}  ${pageCount} pages x ${pageSize} B, freelist ${freelist}`);
console.log(`pragmas    autocheckpoint=${autocheckpoint} cache=${cacheMiB}MiB mmap=${mmapMiB}MiB synchronous=NORMAL wal`);
console.log(`payload    ${(BREAKDOWN_PAYLOAD.length / 1024).toFixed(0)} KiB prompt breakdown\n`);

const largestChat = db
  .query("SELECT chat_id, COUNT(*) AS rows FROM messages GROUP BY chat_id ORDER BY rows DESC LIMIT 1")
  .get() as { chat_id: string; rows: number } | null;
const userId = (db.query("SELECT user_id FROM chats WHERE user_id IS NOT NULL LIMIT 1").get() as any)?.user_id as string | undefined;

const insertMessage = db.query(
  `INSERT INTO messages (id, chat_id, index_in_chat, is_user, name, content, send_date, swipe_id, swipes, swipe_dates, extra, created_at)
   VALUES (?, ?, ?, 0, 'Char', ?, unixepoch(), 0, '["hi"]', '[]', '{}', unixepoch())`,
);
const insertBreakdown = db.query(
  `INSERT INTO message_breakdowns (message_id, chat_id, user_id, data)
   VALUES (?, ?, ?, ?)
   ON CONFLICT(message_id) DO UPDATE SET data = excluded.data`,
);

if (largestChat) {
  const startIndex = ((db.query("SELECT MAX(index_in_chat) AS m FROM messages WHERE chat_id = ?").get(largestChat.chat_id) as any)?.m ?? 0) + 1;
  const messageTimes: number[] = [];
  const breakdownTimes: number[] = [];
  const walStart = sizeOf(`${workPath}-wal`);
  for (let index = 0; index < writeCount; index++) {
    const id = crypto.randomUUID();
    let started = now();
    insertMessage.run(id, largestChat.chat_id, startIndex + index, `bench ${index}`);
    messageTimes.push(now() - started);
    started = now();
    insertBreakdown.run(id, largestChat.chat_id, userId ?? null, BREAKDOWN_PAYLOAD);
    breakdownTimes.push(now() - started);
  }
  const walGrowth = sizeOf(`${workPath}-wal`) - walStart;
  console.log(`writes     ${writeCount} message+breakdown pairs into the largest chat (${largestChat.rows} rows)`);
  console.log(
    `  message   p50 ${percentile(messageTimes, 50).toFixed(2)}ms  p95 ${percentile(messageTimes, 95).toFixed(2)}ms  max ${percentile(messageTimes, 100).toFixed(2)}ms`,
  );
  console.log(
    `  breakdown p50 ${percentile(breakdownTimes, 50).toFixed(2)}ms  p95 ${percentile(breakdownTimes, 95).toFixed(2)}ms  max ${percentile(breakdownTimes, 100).toFixed(2)}ms`,
  );
  const perTurn = (messageTimes.reduce((a, b) => a + b, 0) + breakdownTimes.reduce((a, b) => a + b, 0)) / writeCount;
  console.log(`  per turn  ${perTurn.toFixed(2)}ms mean; WAL grew ${mib(walGrowth)} (${(walGrowth / 1024 / writeCount).toFixed(0)} KiB/turn)\n`);
} else {
  console.log("writes     skipped: no chats in this database\n");
}

let started = now();
db.query("PRAGMA wal_checkpoint(PASSIVE)").get();
const walBytes = sizeOf(`${workPath}-wal`);
console.log(`checkpoint PASSIVE ${(now() - started).toFixed(0)}ms for ${mib(walBytes)} of WAL\n`);

function time(label: string, fn: () => unknown, runs = 5): void {
  fn();
  const times: number[] = [];
  for (let index = 0; index < runs; index++) {
    const begin = now();
    fn();
    times.push(now() - begin);
  }
  console.log(`  ${label.padEnd(38)} p50 ${percentile(times, 50).toFixed(2)}ms  p95 ${percentile(times, 95).toFixed(2)}ms`);
}

console.log("reads");
if (largestChat) {
  time(`chat with ${largestChat.rows} messages`, () =>
    db.query("SELECT * FROM messages WHERE chat_id = ? ORDER BY index_in_chat ASC").all(largestChat.chat_id));
}
if (userId) {
  time("recent chats (50 + previews)", () =>
    db.query(`SELECT c.id, c.name, c.metadata, c.updated_at,
        (SELECT COUNT(*) FROM messages WHERE chat_id = c.id) AS message_count,
        (SELECT substr(content, 1, 280) FROM messages WHERE chat_id = c.id ORDER BY index_in_chat DESC LIMIT 1) AS preview
      FROM chats c WHERE c.user_id = ? ORDER BY c.updated_at DESC LIMIT 50`).all(userId));
  time("character page (50 summaries)", () =>
    db.query("SELECT id, name, description, tags FROM characters WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50").all(userId));
}
time("breakdown by id", () => db.query("SELECT data FROM message_breakdowns LIMIT 1").get());
console.log();

started = now();
const quick = (db.query("PRAGMA quick_check").all() as any[]).map((row) => Object.values(row)[0]);
console.log(`quick_check       ${(now() - started).toFixed(0)}ms -> ${quick[0]}`);
started = now();
const full = (db.query("PRAGMA integrity_check").all() as any[]).map((row) => Object.values(row)[0]);
console.log(`integrity_check   ${(now() - started).toFixed(0)}ms -> ${full[0]}`);

started = now();
db.run(`VACUUM INTO '${join(workDir, "vacuumed.db")}'`);
console.log(`VACUUM INTO       ${(now() - started).toFixed(0)}ms -> ${mib(sizeOf(join(workDir, "vacuumed.db")))}\n`);

const heavy = db
  .query(`SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 6`)
  .all() as Array<{ name: string; bytes: number }>;
console.log("largest objects");
for (const row of heavy) console.log(`  ${row.name.padEnd(38)} ${mib(row.bytes)}`);

db.close();
rmSync(workDir, { recursive: true, force: true });
