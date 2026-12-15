import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/**
 * Route handlers that must not execute SQLite on the event loop.
 *
 * The database subprocess exists so a slow query cannot stall unrelated
 * requests, but a synchronous `app.get(path, (c) => …)` handler that calls a
 * service reading through `getDb()` runs the query in the main thread anyway.
 * These routes are the ones the UI hits on every character open, chat open and
 * first paint, so a regression here turns one slow read into a stalled process.
 *
 * Keep this list in sync when a hot route moves to the `*Async` service layer.
 */
const HOT_ASYNC_HANDLERS: { file: string; method: string; path: string }[] = [
  { file: "bootstrap.routes.ts", method: "get", path: "/startup" },
  { file: "characters.routes.ts", method: "get", path: "/" },
  { file: "characters.routes.ts", method: "get", path: "/index" },
  { file: "characters.routes.ts", method: "get", path: "/summary" },
  { file: "characters.routes.ts", method: "get", path: "/tags" },
  { file: "expressions.routes.ts", method: "get", path: "/" },
  { file: "expressions.routes.ts", method: "get", path: "/groups" },
  { file: "character-gallery.routes.ts", method: "get", path: "/" },
];

function readRoute(file: string): string {
  return require("node:fs").readFileSync(join(import.meta.dir, file), "utf8") as string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("hot route handlers run database work off the event loop", () => {
  for (const handler of HOT_ASYNC_HANDLERS) {
    test(`GET ${handler.path} in ${handler.file} is async`, () => {
      const source = readRoute(handler.file);
      const pattern = new RegExp(
        `app\\.${handler.method}\\(\\s*"${escapeRegExp(handler.path)}"\\s*,\\s*(async\\s+)?`,
      );
      const match = pattern.exec(source);
      expect(match).not.toBeNull();
      expect(match?.[1]).toBe("async ");
    });
  }
});
