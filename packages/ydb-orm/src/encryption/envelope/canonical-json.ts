import { YdbEncryptionError } from '../errors.js';

/**
 * Canonical JSON for envelope storage (contract D.2).
 *
 * The encoder is deterministic: object keys are sorted recursively by Unicode
 * code point and no insignificant whitespace is emitted. The parser is a
 * hand-written recursive-descent scanner — NOT `JSON.parse` — because the
 * format contract requires duplicate object keys to be rejected before any
 * value is materialized.
 */

export type CanonicalJsonValue =
  | null
  | boolean
  | number
  | string
  | CanonicalJsonValue[]
  | { [key: string]: CanonicalJsonValue };

/** Maximum canonical envelope size in UTF-8 bytes (ENC-ENV-04). */
export const MAX_ENVELOPE_BYTES = 1_048_576;

/** Maximum nesting depth accepted by the parser (stack-safety bound). */
export const MAX_CANONICAL_JSON_DEPTH = 64;

function envelopeInvalid(detail: string): never {
  throw new YdbEncryptionError('ENCRYPTION_ENVELOPE_INVALID', detail);
}

function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a, (char) => char.codePointAt(0) ?? 0);
  const right = Array.from(b, (char) => char.codePointAt(0) ?? 0);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return left.length - right.length;
}

function encodeValue(value: CanonicalJsonValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      envelopeInvalid('canonical JSON cannot encode a non-finite number');
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? 'null' : encodeValue(item)))
      .join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort(compareCodePoints);
    const pairs: string[] = [];
    for (const key of keys) {
      pairs.push(
        `${JSON.stringify(key)}:${encodeValue(
          (value as Record<string, CanonicalJsonValue>)[key],
        )}`,
      );
    }
    return `{${pairs.join(',')}}`;
  }
  return envelopeInvalid(
    `canonical JSON cannot encode a ${typeof value} value`,
  );
}

/** Encodes a value as canonical JSON (recursive code-point key ordering). */
export function canonicalJson(value: CanonicalJsonValue): string {
  return encodeValue(value);
}

const WHITESPACE = new Set([' ', '\t', '\n', '\r']);

/**
 * Recursive-descent canonical JSON parser.
 *
 * Rejects input larger than 1 MiB of UTF-8, duplicate object keys, trailing
 * garbage, unquoted keys and comments. Keys keep their encounter order — the
 * schema layer never relies on object key ordering.
 */
export function parseCanonicalJson(text: string): CanonicalJsonValue {
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength > MAX_ENVELOPE_BYTES) {
    envelopeInvalid(
      `envelope exceeds ${MAX_ENVELOPE_BYTES} bytes (got ${byteLength})`,
    );
  }

  let index = 0;

  const skipWhitespace = (): void => {
    while (index < text.length && WHITESPACE.has(text[index])) index += 1;
  };

  const fail = (detail: string): never => envelopeInvalid(detail);

  const parseString = (): string => {
    const start = index;
    index += 1; // opening quote
    while (index < text.length) {
      const char = text[index];
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === '"') {
        index += 1;
        const token = text.slice(start, index);
        try {
          return JSON.parse(token) as string;
        } catch {
          return fail('invalid string escape');
        }
      }
      if (char.charCodeAt(0) < 0x20) {
        return fail('unescaped control character in string');
      }
      index += 1;
    }
    return fail('unterminated string');
  };

  const parseNumber = (): number => {
    const start = index;
    if (text[index] === '-') index += 1;
    if (text[index] === '0') {
      index += 1;
    } else if (text[index] >= '1' && text[index] <= '9') {
      while (text[index] >= '0' && text[index] <= '9') index += 1;
    } else {
      return fail('invalid number');
    }
    if (text[index] === '.') {
      index += 1;
      if (!(text[index] >= '0' && text[index] <= '9')) {
        return fail('invalid number fraction');
      }
      while (text[index] >= '0' && text[index] <= '9') index += 1;
    }
    if (text[index] === 'e' || text[index] === 'E') {
      index += 1;
      if (text[index] === '+' || text[index] === '-') index += 1;
      if (!(text[index] >= '0' && text[index] <= '9')) {
        return fail('invalid number exponent');
      }
      while (text[index] >= '0' && text[index] <= '9') index += 1;
    }
    const value = Number(text.slice(start, index));
    if (!Number.isFinite(value)) {
      return fail('number is not finite');
    }
    return value;
  };

  const parseValue = (depth: number): CanonicalJsonValue => {
    if (depth > MAX_CANONICAL_JSON_DEPTH) {
      return fail(`nesting depth exceeds ${MAX_CANONICAL_JSON_DEPTH}`);
    }
    skipWhitespace();
    const char = text[index];
    if (char === '{') return parseObject(depth);
    if (char === '[') return parseArray(depth);
    if (char === '"') return parseString();
    if (char === 't') {
      if (text.startsWith('true', index)) {
        index += 4;
        return true;
      }
      return fail('invalid literal');
    }
    if (char === 'f') {
      if (text.startsWith('false', index)) {
        index += 5;
        return false;
      }
      return fail('invalid literal');
    }
    if (char === 'n') {
      if (text.startsWith('null', index)) {
        index += 4;
        return null;
      }
      return fail('invalid literal');
    }
    if (char === '-' || (char >= '0' && char <= '9')) return parseNumber();
    return fail(
      index >= text.length
        ? 'unexpected end of input'
        : `unexpected character ${JSON.stringify(char)}`,
    );
  };

  const parseObject = (
    depth: number,
  ): { [key: string]: CanonicalJsonValue } => {
    index += 1; // {
    const result: { [key: string]: CanonicalJsonValue } = {};
    const seen = new Set<string>();
    skipWhitespace();
    if (text[index] === '}') {
      index += 1;
      return result;
    }
    while (index < text.length) {
      skipWhitespace();
      if (text[index] !== '"') return fail('object keys must be strings');
      const key = parseString();
      if (seen.has(key)) {
        return fail(`duplicate key ${JSON.stringify(key)}`);
      }
      seen.add(key);
      skipWhitespace();
      if (text[index] !== ':') return fail('expected ":" after object key');
      index += 1;
      // Own-property definition: assigning "__proto__" would otherwise invoke
      // the prototype setter and leave the key invisible to exact-key checks.
      Object.defineProperty(result, key, {
        value: parseValue(depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      skipWhitespace();
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === '}') {
        index += 1;
        return result;
      }
      return fail('expected "," or "}" in object');
    }
    return fail('unterminated object');
  };

  const parseArray = (depth: number): CanonicalJsonValue[] => {
    index += 1; // [
    const result: CanonicalJsonValue[] = [];
    skipWhitespace();
    if (text[index] === ']') {
      index += 1;
      return result;
    }
    while (index < text.length) {
      result.push(parseValue(depth + 1));
      skipWhitespace();
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === ']') {
        index += 1;
        return result;
      }
      return fail('expected "," or "]" in array');
    }
    return fail('unterminated array');
  };

  const value = parseValue(1);
  skipWhitespace();
  if (index !== text.length) {
    return fail('trailing garbage after JSON value');
  }
  return value;
}
