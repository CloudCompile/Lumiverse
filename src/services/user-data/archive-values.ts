/**
 * Portable archive values.
 *
 * NDJSON keeps rows as JSON, which has no binary type. Column values that are
 * BLOBs (compressed prompt breakdowns, future binary columns) are therefore
 * carried as `{ "$blob": "<base64>" }` so a round-trip through export and
 * import preserves bytes instead of exploding them into `{"0":31,...}` objects.
 * Everything else is written unchanged, so archives stay readable and older
 * archives keep importing.
 */
const BLOB_TAG = "$blob";

function isBinary(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

export function encodeArchiveRow(row: Record<string, any>): Record<string, any> {
  let encoded: Record<string, any> | null = null;
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (!isBinary(value)) continue;
    encoded ??= { ...row };
    encoded[key] = { [BLOB_TAG]: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
  }
  return encoded ?? row;
}

export function decodeArchiveValue(value: unknown): unknown {
  if (value === null || typeof value !== "object" || isBinary(value)) return value;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== BLOB_TAG) return value;
  const payload = record[BLOB_TAG];
  if (typeof payload !== "string") return value;
  return new Uint8Array(Buffer.from(payload, "base64"));
}
