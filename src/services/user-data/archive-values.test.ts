import { describe, expect, test } from "bun:test";
import { decodeArchiveValue, encodeArchiveRow } from "./archive-values";

const roundTrip = (row: Record<string, any>) =>
  JSON.parse(JSON.stringify(encodeArchiveRow(row))) as Record<string, any>;

describe("archive values", () => {
  test("leaves ordinary rows untouched", () => {
    const row = { id: "m1", content: "hello", count: 3, nested: { a: 1 } };
    expect(roundTrip(row)).toEqual(row);
  });

  test("carries blobs through an NDJSON JSON round-trip", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const decoded = roundTrip({ message_id: "m1", data: Buffer.from(bytes) }) as Record<string, unknown>;
    expect(decoded.data).toEqual({ $blob: "AAEC+v8=" });
    expect(new Uint8Array(Array.from(decodeArchiveValue(decoded.data) as Uint8Array))).toEqual(bytes);
  });

  test("preserves a plain object that is not a blob marker", () => {
    const value = { $blob: 1 } as unknown;
    expect(decodeArchiveValue(value)).toBe(value);
    expect(decodeArchiveValue({ other: "x" })).toEqual({ other: "x" });
    expect(decodeArchiveValue("text")).toBe("text");
    expect(decodeArchiveValue(null)).toBeNull();
  });

  test("encodes only the binary columns of a row", () => {
    const row = { id: "x", data: new Uint8Array([7]) };
    const encoded = encodeArchiveRow(row) as Record<string, any>;
    expect(encoded.id).toBe("x");
    expect(typeof encoded.data.$blob).toBe("string");
  });
});
