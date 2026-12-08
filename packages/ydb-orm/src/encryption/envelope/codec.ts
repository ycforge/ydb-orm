import { YdbEncryptionError } from '../errors.js';
import { isValidProviderId, isValidKeyVersion } from './references.js';
import {
  MAX_ENVELOPE_BYTES,
  canonicalJson,
  parseCanonicalJson,
  type CanonicalJsonValue,
} from './canonical-json.js';
import {
  ENVELOPE_FORMAT,
  type YdbEnvelopeEek,
  type YdbEnvelopeEekWrapping,
  type YdbEnvelopeFieldEntry,
  type YdbEnvelopeFieldKey,
  type YdbEnvelopeTenant,
  type YdbEnvelopeV1,
} from './types.js';
import type {
  YdbMasterKeyReference,
  YdbTenantKeyReference,
} from './references.js';

/** Optional metadata cross-checks applied by the caller after decoding. */
export interface YdbEnvelopeDecodeOptions {
  /** Entity encrypted property names. */
  encryptedFields?: readonly string[];
  /** Non-lazy encrypted fields whose stored ciphertext is non-null. */
  requiredFields?: readonly string[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function invalid(detail: string): never {
  throw new YdbEncryptionError('ENCRYPTION_ENVELOPE_INVALID', detail);
}

const BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Encodes bytes as standard padded base64 (ENC-ENV-02). */
export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/** Decodes standard padded base64, rejecting non-canonical representations. */
export function decodeBase64(value: string, what = 'base64 value'): Uint8Array {
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    return invalid(`${what} is not canonical padded base64`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) {
    return invalid(`${what} is not canonical padded base64`);
  }
  return new Uint8Array(bytes);
}

function readString(
  object: Record<string, CanonicalJsonValue>,
  key: string,
  where: string,
): string {
  const value = object[key];
  if (typeof value !== 'string') {
    return invalid(`${where}.${key} must be a string`);
  }
  return value;
}

function assertExactKeys(
  object: Record<string, CanonicalJsonValue>,
  allowed: readonly string[],
  required: readonly string[],
  where: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(object)) {
    if (!allowedSet.has(key)) {
      return invalid(`${where} has unexpected field ${JSON.stringify(key)}`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(object, key)) {
      return invalid(`${where} is missing field ${JSON.stringify(key)}`);
    }
  }
}

function parseTenant(
  value: CanonicalJsonValue,
  where: string,
): YdbEnvelopeTenant {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${where} must be an object`);
  }
  const object = value as Record<string, CanonicalJsonValue>;
  assertExactKeys(
    object,
    ['name', 'primaryKeyValue'],
    ['name', 'primaryKeyValue'],
    where,
  );
  return {
    name: readString(object, 'name', where),
    primaryKeyValue: readString(object, 'primaryKeyValue', where),
  };
}

function parseMasterReference(
  value: CanonicalJsonValue,
  where: string,
): YdbMasterKeyReference {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${where} must be an object`);
  }
  const object = value as Record<string, CanonicalJsonValue>;
  assertExactKeys(
    object,
    ['providerId', 'mekId', 'mekVersion'],
    ['providerId', 'mekId', 'mekVersion'],
    where,
  );
  const providerId = readString(object, 'providerId', where);
  if (!isValidProviderId(providerId)) {
    return invalid(`${where}.providerId is not a stable provider id`);
  }
  return {
    providerId,
    mekId: readString(object, 'mekId', where),
    mekVersion: readString(object, 'mekVersion', where),
  };
}

function parseTenantReference(
  value: CanonicalJsonValue,
  where: string,
): YdbTenantKeyReference {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${where} must be an object`);
  }
  const object = value as Record<string, CanonicalJsonValue>;
  assertExactKeys(
    object,
    [
      'providerId',
      'tenantName',
      'tenantPrimaryKeyValue',
      'tekId',
      'tekVersion',
    ],
    [
      'providerId',
      'tenantName',
      'tenantPrimaryKeyValue',
      'tekId',
      'tekVersion',
    ],
    where,
  );
  const providerId = readString(object, 'providerId', where);
  if (!isValidProviderId(providerId)) {
    return invalid(`${where}.providerId is not a stable provider id`);
  }
  const tekVersion = readString(object, 'tekVersion', where);
  if (!isValidKeyVersion(tekVersion)) {
    return invalid(`${where}.tekVersion is not a positive decimal version`);
  }
  return {
    providerId,
    tenantName: readString(object, 'tenantName', where),
    tenantPrimaryKeyValue: readString(object, 'tenantPrimaryKeyValue', where),
    tekId: readString(object, 'tekId', where),
    tekVersion,
  };
}

function parseWrapping(
  value: CanonicalJsonValue,
  mode: YdbEnvelopeV1['mode'],
  where: string,
): YdbEnvelopeEekWrapping {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${where} must be an object`);
  }
  const object = value as Record<string, CanonicalJsonValue>;
  const kind = readString(object, 'kind', where);
  if (mode === 'full') {
    if (kind !== 'tek') {
      return invalid(`${where}.kind must be "tek" for mode "full"`);
    }
    assertExactKeys(
      object,
      ['kind', 'reference', 'algorithmId'],
      ['kind', 'reference'],
      where,
    );
    return {
      kind: 'tek',
      reference: parseTenantReference(object.reference, `${where}.reference`),
      ...(object.algorithmId !== undefined
        ? { algorithmId: readString(object, 'algorithmId', where) }
        : {}),
    };
  }
  if (kind !== 'mek') {
    return invalid(`${where}.kind must be "mek" for mode "per-entity"`);
  }
  assertExactKeys(
    object,
    ['kind', 'reference', 'algorithmId'],
    ['kind', 'reference'],
    where,
  );
  return {
    kind: 'mek',
    reference: parseMasterReference(object.reference, `${where}.reference`),
    ...(object.algorithmId !== undefined
      ? { algorithmId: readString(object, 'algorithmId', where) }
      : {}),
  };
}

function parseEek(
  value: CanonicalJsonValue,
  mode: YdbEnvelopeV1['mode'],
  where: string,
): YdbEnvelopeEek {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${where} must be an object`);
  }
  const object = value as Record<string, CanonicalJsonValue>;
  assertExactKeys(
    object,
    ['id', 'version', 'keyFormatId', 'wrappedKey', 'wrapping'],
    ['id', 'version', 'keyFormatId', 'wrappedKey', 'wrapping'],
    where,
  );
  const version = readString(object, 'version', where);
  if (!isValidKeyVersion(version)) {
    return invalid(`${where}.version is not a positive decimal version`);
  }
  const wrappedKey = readString(object, 'wrappedKey', where);
  decodeBase64(wrappedKey, `${where}.wrappedKey`);
  return {
    id: readString(object, 'id', where),
    version,
    keyFormatId: readString(object, 'keyFormatId', where),
    wrappedKey,
    wrapping: parseWrapping(object.wrapping, mode, `${where}.wrapping`),
  };
}

function parseFieldKey(
  value: CanonicalJsonValue,
  mode: YdbEnvelopeV1['mode'],
  where: string,
): YdbEnvelopeFieldKey {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${where} must be an object`);
  }
  const object = value as Record<string, CanonicalJsonValue>;
  const kind = readString(object, 'kind', where);
  if (mode === 'per-tenant') {
    if (kind !== 'tek') {
      return invalid(`${where}.kind must be "tek" for mode "per-tenant"`);
    }
    assertExactKeys(
      object,
      ['kind', 'reference'],
      ['kind', 'reference'],
      where,
    );
    return {
      kind: 'tek',
      reference: parseTenantReference(object.reference, `${where}.reference`),
    };
  }
  if (kind !== 'eek') {
    return invalid(
      `${where}.kind must be "eek" for mode ${JSON.stringify(mode)}`,
    );
  }
  assertExactKeys(
    object,
    ['kind', 'eekId', 'eekVersion'],
    ['kind', 'eekId', 'eekVersion'],
    where,
  );
  const eekVersion = readString(object, 'eekVersion', where);
  if (!isValidKeyVersion(eekVersion)) {
    return invalid(`${where}.eekVersion is not a positive decimal version`);
  }
  return {
    kind: 'eek',
    eekId: readString(object, 'eekId', where),
    eekVersion,
  };
}

function parseFieldEntry(
  value: CanonicalJsonValue,
  mode: YdbEnvelopeV1['mode'],
  where: string,
): YdbEnvelopeFieldEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${where} must be an object`);
  }
  const object = value as Record<string, CanonicalJsonValue>;
  assertExactKeys(
    object,
    ['providerId', 'algorithmId', 'key'],
    ['providerId', 'key'],
    where,
  );
  const providerId = readString(object, 'providerId', where);
  if (!isValidProviderId(providerId)) {
    return invalid(`${where}.providerId is not a stable provider id`);
  }
  return {
    providerId,
    ...(object.algorithmId !== undefined
      ? { algorithmId: readString(object, 'algorithmId', where) }
      : {}),
    key: parseFieldKey(object.key, mode, `${where}.key`),
  };
}

const TOP_LEVEL_KEYS: Record<
  YdbEnvelopeV1['mode'],
  { allowed: readonly string[]; required: readonly string[] }
> = {
  full: {
    allowed: ['format', 'mode', 'tenant', 'eek', 'fields'],
    required: ['format', 'mode', 'tenant', 'eek', 'fields'],
  },
  'per-tenant': {
    allowed: ['format', 'mode', 'tenant', 'fields'],
    required: ['format', 'mode', 'tenant', 'fields'],
  },
  'per-entity': {
    allowed: ['format', 'mode', 'eek', 'fields'],
    required: ['format', 'mode', 'eek', 'fields'],
  },
};

/** Encodes an envelope as canonical UTF-8 JSON bytes. */
export function encodeEnvelope(envelope: YdbEnvelopeV1): Uint8Array {
  const text = canonicalJson(envelope as unknown as CanonicalJsonValue);
  const bytes = encoder.encode(text);
  if (bytes.length > MAX_ENVELOPE_BYTES) {
    return invalid(
      `envelope exceeds ${MAX_ENVELOPE_BYTES} bytes (got ${bytes.length})`,
    );
  }
  return bytes;
}

/**
 * Decodes and validates a stored envelope (contract D.3).
 *
 * Steps run in the documented order. Row-level checks that need metadata
 * (`fields` subset / required-field completeness) are applied when
 * `options.encryptedFields` / `options.requiredFields` are provided; the
 * scheme-column comparison is the reader's responsibility.
 */
export function decodeEnvelope(
  bytes: Uint8Array,
  options?: YdbEnvelopeDecodeOptions,
): YdbEnvelopeV1 {
  if (!(bytes instanceof Uint8Array)) {
    return invalid('envelope bytes must be a Uint8Array');
  }
  if (bytes.length === 0 || bytes.length > MAX_ENVELOPE_BYTES) {
    return invalid(
      `envelope size ${bytes.length} is outside the allowed range (1..${MAX_ENVELOPE_BYTES} bytes)`,
    );
  }

  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return invalid('envelope is not valid UTF-8');
  }

  const parsed = parseCanonicalJson(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return invalid('envelope must be a JSON object');
  }
  const object = parsed as Record<string, CanonicalJsonValue>;

  if (object.format !== ENVELOPE_FORMAT) {
    return invalid(`unknown format ${JSON.stringify(object.format ?? null)}`);
  }
  const mode = object.mode;
  if (mode !== 'full' && mode !== 'per-tenant' && mode !== 'per-entity') {
    return invalid(`unknown mode ${JSON.stringify(mode ?? null)}`);
  }

  const topLevel = TOP_LEVEL_KEYS[mode];
  assertExactKeys(object, topLevel.allowed, topLevel.required, 'envelope');

  const tenant =
    mode === 'per-entity'
      ? undefined
      : parseTenant(object.tenant, 'envelope.tenant');
  const eek =
    mode === 'per-tenant'
      ? undefined
      : parseEek(object.eek, mode, 'envelope.eek');

  const fieldsValue = object.fields;
  if (
    fieldsValue === null ||
    typeof fieldsValue !== 'object' ||
    Array.isArray(fieldsValue)
  ) {
    return invalid('envelope.fields must be an object');
  }
  const fields: Record<string, YdbEnvelopeFieldEntry> = {};
  for (const [name, entry] of Object.entries(
    fieldsValue as Record<string, CanonicalJsonValue>,
  )) {
    fields[name] = parseFieldEntry(entry, mode, `envelope.fields.${name}`);
  }

  if (options?.encryptedFields !== undefined) {
    const known = new Set(options.encryptedFields);
    for (const name of Object.keys(fields)) {
      if (!known.has(name)) {
        return invalid(
          `envelope defines unexpected field ${JSON.stringify(name)}`,
        );
      }
    }
  }
  for (const name of options?.requiredFields ?? []) {
    if (!Object.hasOwn(fields, name)) {
      return invalid(
        `envelope is missing required field ${JSON.stringify(name)}`,
      );
    }
  }

  return {
    format: ENVELOPE_FORMAT,
    mode,
    ...(tenant !== undefined ? { tenant } : {}),
    ...(eek !== undefined ? { eek } : {}),
    fields,
  };
}
