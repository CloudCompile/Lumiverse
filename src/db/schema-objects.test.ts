import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  countDeclaredSchemaStatements,
  findMissingSchemaObjects,
  parseDeclaredSchemaObjects,
  reconcileSchemaObjects,
} from "./schema-objects";

const schema = `
CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER DEFAULT 0, owner TEXT);
CREATE TABLE log (id INTEGER);
`;

function db(): Database {
  const database = new Database(":memory:");
  database.exec(schema);
  return database;
}

describe("parseDeclaredSchemaObjects", () => {
  test("reads a declaration that spans several lines", () => {
    const parsed = parseDeclaredSchemaObjects(`
CREATE INDEX idx_t_owner_updated
  ON t (owner, n DESC)
  WHERE owner IS NOT NULL;
`);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.name).toBe("idx_t_owner_updated");
    expect(parsed[0]?.kind).toBe("index");
    expect(parsed[0]?.sql).toContain("WHERE owner IS NOT NULL");
    expect(parsed[0]?.sql.endsWith(";")).toBe(false);
  });

  test("keeps a trigger body that contains semicolons intact", () => {
    const parsed = parseDeclaredSchemaObjects(`
CREATE TRIGGER trg_two_statements AFTER INSERT ON t
BEGIN
  UPDATE t SET n = n + 1 WHERE id = new.id;
  INSERT INTO log (id) VALUES (new.id);
END;

CREATE INDEX idx_after ON t (owner);
`);
    expect(parsed.map((object) => object.name)).toEqual(["trg_two_statements", "idx_after"]);
    expect(parsed[0]?.kind).toBe("trigger");
    expect(parsed[0]?.sql).toContain("INSERT INTO log");
  });

  test("ends a single-line trigger at its own END instead of swallowing the file", () => {
    const parsed = parseDeclaredSchemaObjects(`
CREATE TRIGGER trg_one_line AFTER INSERT ON t BEGIN UPDATE t SET n = 1; END;
CREATE INDEX idx_after_single_line ON t (owner);
`);
    expect(parsed.map((object) => object.name)).toEqual(["trg_one_line", "idx_after_single_line"]);
  });

  test("accepts declarations that already carry IF NOT EXISTS", () => {
    const parsed = parseDeclaredSchemaObjects("CREATE UNIQUE INDEX IF NOT EXISTS uidx_t_owner ON t (owner);");
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.name).toBe("uidx_t_owner");
  });

  test("reads bracketed and quoted identifiers", () => {
    const parsed = parseDeclaredSchemaObjects(`
CREATE INDEX [idx_bracketed] ON [t] ([owner]);
CREATE UNIQUE INDEX "uidx_quoted" ON "t" ("n");
CREATE INDEX \`idx_backticked\` ON \`t\` (\`n\`);
`);
    expect(parsed.map((object) => object.name)).toEqual(["idx_bracketed", "uidx_quoted", "idx_backticked"]);
  });

  test("ignores lines that are not declarations", () => {
    const parsed = parseDeclaredSchemaObjects(`
CREATE TABLE other (id INTEGER PRIMARY KEY);
-- CREATE INDEX idx_in_a_comment ON other (id);
INSERT INTO other DEFAULT VALUES;
`);
    expect(parsed).toHaveLength(0);
  });

  test("counts declarations the line scan did not reach", () => {
    const oneLine = "CREATE TABLE t (id INTEGER); CREATE INDEX idx_hidden ON t (id);";
    expect(parseDeclaredSchemaObjects(oneLine)).toHaveLength(0);
    expect(countDeclaredSchemaStatements(oneLine)).toBe(1);
  });

  test("does not count declarations that only appear in comments", () => {
    expect(countDeclaredSchemaStatements(`
-- CREATE INDEX idx_mentioned ON t (owner);
/* CREATE TRIGGER trg_mentioned AFTER INSERT ON t BEGIN END; */
CREATE INDEX idx_real ON t (owner);
`)).toBe(1);
  });
});

describe("findMissingSchemaObjects", () => {
  test("separates missing indexes from missing triggers", () => {
    const database = db();
    const parsed = parseDeclaredSchemaObjects(`
CREATE INDEX idx_present ON t (owner);
CREATE INDEX idx_absent ON t (n);
CREATE TRIGGER trg_absent AFTER INSERT ON t BEGIN UPDATE t SET n = n + 1 WHERE id = new.id; END;
`);
    database.exec("CREATE INDEX idx_present ON t (owner)");
    expect(findMissingSchemaObjects(database, parsed)).toEqual({
      indexes: ["idx_absent"],
      triggers: ["trg_absent"],
    });
    database.close();
  });
});

describe("reconcileSchemaObjects", () => {
  test("creates what is missing and reports it", () => {
    const database = db();
    const baseline = `
CREATE INDEX idx_t_owner ON t (owner);
CREATE INDEX idx_t_n ON t (n);
CREATE TRIGGER trg_t AFTER INSERT ON t BEGIN UPDATE t SET n = n + 1 WHERE id = new.id; END;
`;
    const result = reconcileSchemaObjects(database, baseline);
    expect(result.declared).toBe(3);
    expect(result.declarationsInFile).toBe(3);
    expect(result.repaired.map((object) => object.name).sort()).toEqual(["idx_t_n", "idx_t_owner", "trg_t"]);
    expect(result.failed).toEqual([]);
    expect(result.missing).toEqual({ indexes: [], triggers: [] });
    database.close();
  });

  test("repairs nothing on a second run", () => {
    const database = db();
    const baseline = "CREATE INDEX idx_t_owner ON t (owner);";
    expect(reconcileSchemaObjects(database, baseline).repaired).toHaveLength(1);
    const second = reconcileSchemaObjects(database, baseline);
    expect(second.repaired).toHaveLength(0);
    expect(second.failed).toEqual([]);
    database.close();
  });

  test("keeps repairing when one declaration cannot be created", () => {
    const database = db();
    const result = reconcileSchemaObjects(database, `
CREATE INDEX idx_on_missing_table ON absent (id);
CREATE INDEX idx_t_owner ON t (owner);
`);
    expect(result.failed.map((failure) => failure.name)).toEqual(["idx_on_missing_table"]);
    expect(result.failed[0]?.error).toContain("no such table");
    expect(result.repaired.map((object) => object.name)).toEqual(["idx_t_owner"]);
    expect(result.missing.indexes).toEqual(["idx_on_missing_table"]);
    database.close();
  });
});
