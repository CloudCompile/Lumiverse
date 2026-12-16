/**
 * Compresses prompt-breakdown payloads written before compression existed.
 *
 * Usage:
 *   bun run scripts/compress-message-breakdowns.ts [--db path] [--batch 200] [--vacuum]
 *
 * Safe to interrupt and re-run: every batch is committed on its own and only
 * rows that are still plain JSON text are converted. Reclaiming the freed pages
 * needs a VACUUM, so pass --vacuum when the service is idle (or let the
 * operator's automatic vacuum do it later).
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { env } from "../src/env";
import { closeDatabase, getDatabasePath, initDatabase } from "../src/db/connection";
import { collectDatabaseStats, ensureVacuumDiskHeadroom } from "../src/db/maintenance";
import { compressStoredBreakdowns } from "../src/services/breakdown.service";

const args = process.argv.slice(2);
function flag(name: string): boolean {
  return args.includes(`--${name}`);
}
function option(name: string, fallback: string): string {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const dbPath = option("db", `${env.dataDir}/lumiverse.db`);
const batchSize = Math.max(1, Number(option("batch", "200")) || 200);

if (!existsSync(dbPath)) {
  console.error(`[breakdown-compress] database not found: ${dbPath}`);
  process.exit(1);
}

const db = initDatabase(dbPath);
const before = collectDatabaseStats(db, dbPath);
console.log(`[breakdown-compress] ${dbPath} — ${(before.fileBytes / 1048576).toFixed(1)} MiB`);

let batches = 0;
let compressed = 0;
let bytesBefore = 0;
let bytesAfter = 0;
for (;;) {
  const result = compressStoredBreakdowns(db, batchSize);
  if (result.scanned === 0) break;
  compressed += result.compressed;
  bytesBefore += result.bytesBefore;
  bytesAfter += result.bytesAfter;
  batches++;
  const saved = (result.bytesBefore - result.bytesAfter) / 1048576;
  console.log(
    `[breakdown-compress] batch ${batches}: ${result.compressed}/${result.scanned} rows, ${saved.toFixed(1)} MiB saved`,
  );
}

if (compressed === 0) {
  console.log("[breakdown-compress] nothing to do — every breakdown is already compressed");
} else {
  const ratio = bytesAfter > 0 ? bytesBefore / bytesAfter : 0;
  console.log(
    `[breakdown-compress] compressed ${compressed} row(s): ${(bytesBefore / 1048576).toFixed(1)} MiB -> ` +
      `${(bytesAfter / 1048576).toFixed(1)} MiB (${ratio.toFixed(1)}x)`,
  );
}

if (flag("vacuum")) {
  const stats = collectDatabaseStats(db, dbPath);
  ensureVacuumDiskHeadroom(stats);
  const started = Date.now();
  db.run("VACUUM");
  console.log(`[breakdown-compress] VACUUM finished in ${Date.now() - started}ms`);
}

const after = collectDatabaseStats(db, dbPath);
console.log(
  `[breakdown-compress] done — ${(after.fileBytes / 1048576).toFixed(1)} MiB on disk, ` +
    `freelist ${after.freelistCount} pages (${(after.freeBytes / 1048576).toFixed(1)} MiB reclaimable)`,
);
closeDatabase();
console.log(`[breakdown-compress] result path: ${getDatabasePath()}`);
