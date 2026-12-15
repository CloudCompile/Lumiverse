import type { Database } from "bun:sqlite";

/**
 * Declared schema objects from baseline.sql — the indexes and triggers the query
 * plans depend on. Tables are created by the baseline or by migrations, but a
 * database bootstrapped from an older baseline (or restored from a table-only
 * dump) can be missing these objects while `_migrations` still records their
 * migrations as applied. Nothing then fails: every hot query silently degrades
 * to a full table scan, and `hasImageReferenceIndex` disables the reference
 * index because its triggers are absent.
 *
 * This module treats the baseline's index/trigger declarations as a runtime
 * invariant: missing objects are recreated idempotently at startup and any that
 * cannot be recreated are reported instead of being swallowed.
 */

export interface DeclaredSchemaObject {
  name: string;
  kind: "index" | "trigger";
  sql: string;
}

const STATEMENT_START = /^CREATE\s+(UNIQUE\s+)?(INDEX|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][\w$]*)["`\]]?/i;
// A trigger ends at its own `END;`, which may close a multi-line body or sit at
// the tail of a single-line statement.
const TRIGGER_END = /(?:^|[\s;])END\s*;\s*$/i;
const BODY_OPEN = /\bBEGIN\b/i;
const DECLARATION = /\bCREATE\s+(?:UNIQUE\s+)?(?:INDEX|TRIGGER)\b/gi;

export function parseDeclaredSchemaObjects(sql: string): DeclaredSchemaObject[] {
  const lines = sql.split(/\r?\n/);
  const objects: DeclaredSchemaObject[] = [];
  for (let index = 0; index < lines.length; index++) {
    const start = STATEMENT_START.exec(lines[index]?.trim() ?? "");
    if (!start) continue;
    const kind = start[2]?.toUpperCase() === "INDEX" ? "index" : "trigger";
    const name = start[3]!;
    const body: string[] = [];
    let opened = false;
    for (; index < lines.length; index++) {
      const line = lines[index]!;
      body.push(line);
      if (kind === "trigger" && BODY_OPEN.test(line)) opened = true;
      // Triggers run to `END;`; everything else (and any single-statement
      // trigger) ends at the first terminating semicolon.
      const terminates = kind === "trigger" && opened
        ? TRIGGER_END.test(line)
        : line.trimEnd().endsWith(";");
      if (terminates) break;
    }
    objects.push({
      name,
      kind,
      sql: body.join("\n").trim().replace(/;\s*$/, ""),
    });
  }
  return objects;
}

function withIfNotExists(sql: string): string {
  if (/^CREATE\s+(?:UNIQUE\s+)?(?:INDEX|TRIGGER)\s+IF\s+NOT\s+EXISTS/i.test(sql)) return sql;
  return sql.replace(
    /^CREATE\s+(UNIQUE\s+)?(INDEX|TRIGGER)\s+/i,
    (_match, unique: string | undefined, keyword: string) =>
      `CREATE ${unique ?? ""}${keyword} IF NOT EXISTS `,
  );
}

function existingObjectNames(db: Database): Set<string> {
  const rows = db
    .query("SELECT name FROM sqlite_master WHERE type IN ('index', 'trigger')")
    .all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

export interface MissingSchemaObjects {
  indexes: string[];
  triggers: string[];
}

export function findMissingSchemaObjects(
  db: Database,
  objects: DeclaredSchemaObject[],
): MissingSchemaObjects {
  const existing = existingObjectNames(db);
  const missing: MissingSchemaObjects = { indexes: [], triggers: [] };
  for (const object of objects) {
    if (existing.has(object.name)) continue;
    (object.kind === "index" ? missing.indexes : missing.triggers).push(object.name);
  }
  return missing;
}

/**
 * Count the declarations actually present in the file, independent of the line
 * scan. Callers compare it against the parsed count: a baseline reformatted onto
 * one line, or behind a comment marker, would otherwise reconcile nothing while
 * looking healthy. Comments are stripped so prose about an index cannot inflate
 * the count.
 */
export function countDeclaredSchemaStatements(sql: string): number {
  const withoutComments = sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
  return [...withoutComments.matchAll(DECLARATION)].length;
}

export interface SchemaReconciliationResult {
  declared: number;
  declarationsInFile: number;
  repaired: DeclaredSchemaObject[];
  failed: { name: string; kind: "index" | "trigger"; error: string }[];
  missing: MissingSchemaObjects;
  durationMs: number;
}

/**
 * Create any declared index or trigger the database is missing. Each object is
 * applied on its own so one statement referencing a table from a newer schema
 * cannot prevent the rest from being repaired. Callers must still log `missing`
 * afterwards: a repair that could not run is a correctness signal, not a detail.
 */
export function reconcileSchemaObjects(
  db: Database,
  baselineSql: string,
): SchemaReconciliationResult {
  const started = performance.now();
  const declared = parseDeclaredSchemaObjects(baselineSql);
  const existing = existingObjectNames(db);
  const repaired: DeclaredSchemaObject[] = [];
  const failed: SchemaReconciliationResult["failed"] = [];

  for (const object of declared) {
    if (existing.has(object.name)) continue;
    try {
      db.run(withIfNotExists(object.sql));
      repaired.push(object);
    } catch (error) {
      failed.push({
        name: object.name,
        kind: object.kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    declared: declared.length,
    declarationsInFile: countDeclaredSchemaStatements(baselineSql),
    repaired,
    failed,
    missing: findMissingSchemaObjects(db, declared),
    durationMs: performance.now() - started,
  };
}
