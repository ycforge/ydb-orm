import type { RawProjectionField } from './raw-projection.js';

export interface RawDecodeOptions {
  /** Int64 representation; defaults to safe JS numbers. */
  int64?: 'number' | 'bigint';
}

const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_INTEGER = -MAX_SAFE_INTEGER;

function decodeInt64(
  value: unknown,
  mode: 'number' | 'bigint',
  type: 'Int64' | 'Uint64',
): unknown {
  if (value === null || value === undefined) return null;
  let big: bigint;
  if (typeof value === 'bigint') {
    big = value;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`Invalid ${type} result: not an integer`);
    }
    if (mode === 'bigint') return BigInt(value);
    if (!Number.isSafeInteger(value)) {
      throw new Error(
        `${type} result is outside the safe integer range; use { int64: 'bigint' } for exact values`,
      );
    }
    return value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new Error(`Invalid ${type} result: not an integer`);
    }
    big = BigInt(trimmed);
  } else {
    throw new Error(`Invalid ${type} result`);
  }
  if (type === 'Uint64' && big < 0n) {
    throw new Error(`Invalid Uint64 result: negative value`);
  }
  if (mode === 'bigint') return big;
  if (big > MAX_SAFE_INTEGER || big < MIN_SAFE_INTEGER) {
    throw new Error(
      `${type} result is outside the safe integer range; use { int64: 'bigint' } for exact values`,
    );
  }
  return Number(big);
}

/**
 * Null-preserving raw row decoder: projects only the validated alias list,
 * ignores unplanned driver fields and preserves SQL NULL as null before any
 * numeric conversion.
 */
export function decodeRawRows(
  rows: readonly Record<string, unknown>[],
  fields: readonly RawProjectionField[],
  options?: RawDecodeOptions,
): Record<string, unknown>[] {
  const int64Mode = options?.int64 ?? 'number';
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const field of fields) {
      const raw = row[field.alias];
      if (raw === null || raw === undefined) {
        out[field.alias] = null;
      } else if (field.type === 'Int64' || field.type === 'Uint64') {
        out[field.alias] = decodeInt64(raw, int64Mode, field.type);
      } else {
        out[field.alias] = raw;
      }
    }
    return out;
  });
}
