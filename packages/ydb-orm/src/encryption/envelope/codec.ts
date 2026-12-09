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

function asObject(
  value: CanonicalJsonValue,
  where: string,
): Record<string, CanonicalJsonValue> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${where} must be an object`);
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
  const object = asObject(value, where);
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
  const object = asObject(value, where);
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
  const object = asObject(value, where);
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
  return {
    providerId,
    tenantName: readString(object, 'tenantName', where),
    tenantPrimaryKeyValue: readString(object, 'tenantPrimaryKeyValue', where),
    tekId: readString(object, 'tekId', where),
    tekVersion: readString(object, 'tekVersion', where),
  };
}

/**
 * Structurally parses an EEK/wrapping pair without applying mode rules or
 * version checks. Those checks run later in contract D.3 order.
 */
function parseEekShape(
  value: CanonicalJsonValue,
  where: string,
): {
  eek: YdbEnvelopeEek;
  wrappingKind: string;
} {
  const object = asObject(value, where);
  assertExactKeys(
    object,
    ['id', 'version', 'keyFormatId', 'wrappedKey', 'wrapping'],
    ['id', 'version', 'keyFormatId', 'wrappedKey', 'wrapping'],
    where,
  );
  const wrappingObject = asObject(object.wrapping, `${where}.wrapping`);
  const kind = readString(wrappingObject, 'kind', `${where}.wrapping`);
  let wrapping: YdbEnvelopeEekWrapping;
  if (kind === 'tek') {
    assertExactKeys(
      wrappingObject,
      ['kind', 'reference', 'algorithmId'],
      ['kind', 'reference'],
      `${where}.wrapping`,
    );
    wrapping = {
      kind: 'tek',
      reference: parseTenantReference(
        wrappingObject.reference,
        `${where}.wrapping.reference`,
      ),
      ...(wrappingObject.algorithmId !== undefined
        ? {
            algorithmId: readString(
              wrappingObject,
              'algorithmId',
              `${where}.wrapping`,
            ),
          }
        : {}),
    };
  } else if (kind === 'mek') {
    assertExactKeys(
      wrappingObject,
      ['kind', 'reference', 'algorithmId'],
      ['kind', 'reference'],
      `${where}.wrapping`,
    );
    wrapping = {
      kind: 'mek',
      reference: parseMasterReference(
        wrappingObject.reference,
        `${where}.wrapping.reference`,
      ),
      ...(wrappingObject.algorithmId !== undefined
        ? {
            algorithmId: readString(
              wrappingObject,
              'algorithmId',
              `${where}.wrapping`,
            ),
          }
        : {}),
    };
  } else {
    return invalid(
      `${where}.wrapping.kind must be "tek" or "mek" (got ${JSON.stringify(kind)})`,
    );
  }

  return {
    eek: {
      id: readString(object, 'id', where),
      version: readString(object, 'version', where),
      keyFormatId: readString(object, 'keyFormatId', where),
      wrappedKey: readString(object, 'wrappedKey', where),
      wrapping,
    },
    wrappingKind: kind,
  };
}

/** Structurally parses a field key; mode consistency is checked later. */
function parseFieldKeyShape(
  value: CanonicalJsonValue,
  where: string,
): { key: YdbEnvelopeFieldKey; kind: string } {
  const object = asObject(value, where);
  const kind = readString(object, 'kind', where);
  if (kind === 'tek') {
    assertExactKeys(
      object,
      ['kind', 'reference'],
      ['kind', 'reference'],
      where,
    );
    return {
      key: {
        kind: 'tek',
        reference: parseTenantReference(object.reference, `${where}.reference`),
      },
      kind,
    };
  }
  if (kind === 'eek') {
    assertExactKeys(
      object,
      ['kind', 'eekId', 'eekVersion'],
      ['kind', 'eekId', 'eekVersion'],
      where,
    );
    return {
      key: {
        kind: 'eek',
        eekId: readString(object, 'eekId', where),
        eekVersion: readString(object, 'eekVersion', where),
      },
      kind,
    };
  }
  return invalid(
    `${where}.kind must be "tek" or "eek" (got ${JSON.stringify(kind)})`,
  );
}

function parseFieldEntryShape(
  value: CanonicalJsonValue,
  where: string,
): { entry: YdbEnvelopeFieldEntry; kind: string } {
  const object = asObject(value, where);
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
  const parsedKey = parseFieldKeyShape(object.key, `${where}.key`);
  return {
    entry: {
      providerId,
      ...(object.algorithmId !== undefined
        ? { algorithmId: readString(object, 'algorithmId', where) }
        : {}),
      key: parsedKey.key,
    },
    kind: parsedKey.kind,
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

function validateFieldKeyKind(
  mode: YdbEnvelopeV1['mode'],
  entries: readonly { name: string; kind: string }[],
): void {
  const expected = mode === 'per-tenant' ? 'tek' : 'eek';
  for (const entry of entries) {
    if (entry.kind !== expected) {
      return invalid(
        `envelope.fields.${entry.name}.key.kind must be "${expected}" for mode ${JSON.stringify(mode)}`,
      );
    }
  }
}

function validateEekWrappingKind(
  mode: YdbEnvelopeV1['mode'],
  eek: YdbEnvelopeEek | undefined,
  wrappingKind: string | undefined,
): void {
  if (mode === 'per-tenant') return;
  const expected = mode === 'full' ? 'tek' : 'mek';
  if (!eek || wrappingKind !== expected) {
    return invalid(
      `envelope.eek.wrapping.kind must be "${expected}" for mode ${JSON.stringify(mode)}`,
    );
  }
}

function validateVersions(
  eek: YdbEnvelopeEek | undefined,
  fieldKeys: readonly YdbEnvelopeFieldKey[],
): void {
  if (eek) {
    if (!isValidKeyVersion(eek.version)) {
      return invalid('envelope.eek.version is not a positive decimal version');
    }
    if (
      eek.wrapping.kind === 'tek' &&
      !isValidKeyVersion(eek.wrapping.reference.tekVersion)
    ) {
      return invalid(
        'envelope.eek.wrapping.reference.tekVersion is not a positive decimal version',
      );
    }
  }
  for (const key of fieldKeys) {
    if (key.kind === 'tek') {
      if (!isValidKeyVersion(key.reference.tekVersion)) {
        return invalid(
          'envelope field tekVersion is not a positive decimal version',
        );
      }
    } else if (!isValidKeyVersion(key.eekVersion)) {
      return invalid(
        'envelope field eekVersion is not a positive decimal version',
      );
    }
  }
}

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
 * Validation runs in the documented order: size → parse → format → mode →
 * exact top-level keys → field key shapes → field metadata cross-checks →
 * EEK wrapping kind → version/base64 checks. Row-level metadata checks are
 * applied when `options.encryptedFields` / `options.requiredFields` are given;
 * the scheme-column comparison is the reader's responsibility.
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

  // 2. Parse (duplicate keys, grammar).
  const parsed = parseCanonicalJson(text);
  const object = asObject(parsed, 'envelope');

  // 2b. Base64 canonicality belongs to the parse phase (D.3 step 2), before
  // format/field/wrapping/version checks. Inspect the raw eek without trusting
  // its full shape yet.
  if (
    object.eek !== null &&
    typeof object.eek === 'object' &&
    !Array.isArray(object.eek)
  ) {
    const rawEek = object.eek as Record<string, CanonicalJsonValue>;
    if (typeof rawEek.wrappedKey === 'string') {
      decodeBase64(rawEek.wrappedKey, 'envelope.eek.wrappedKey');
    }
  }

  // 3. Format.
  if (object.format !== ENVELOPE_FORMAT) {
    return invalid(`unknown format ${JSON.stringify(object.format ?? null)}`);
  }

  // 4. Mode.
  const mode = object.mode;
  if (mode !== 'full' && mode !== 'per-tenant' && mode !== 'per-entity') {
    return invalid(`unknown mode ${JSON.stringify(mode ?? null)}`);
  }

  // 5. Exact top-level keys for the mode.
  const topLevel = TOP_LEVEL_KEYS[mode];
  assertExactKeys(object, topLevel.allowed, topLevel.required, 'envelope');

  const tenant =
    mode === 'per-entity'
      ? undefined
      : parseTenant(object.tenant, 'envelope.tenant');

  // Fields are parsed structurally before mode/schema cross-checks.
  const fieldsValue = asObject(object.fields, 'envelope.fields');
  const fields: Record<string, YdbEnvelopeFieldEntry> = {};
  const fieldKinds: { name: string; kind: string }[] = [];
  const fieldKeys: YdbEnvelopeFieldKey[] = [];
  for (const [name, entry] of Object.entries(fieldsValue)) {
    const parsedEntry = parseFieldEntryShape(entry, `envelope.fields.${name}`);
    // Own-property assignment so a "__proto__" field name cannot mutate the
    // prototype instead of becoming a validated own entry.
    Object.defineProperty(fields, name, {
      value: parsedEntry.entry,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    fieldKinds.push({ name, kind: parsedEntry.kind });
    fieldKeys.push(parsedEntry.entry.key);
  }

  // 6. Field key shapes must match the mode.
  validateFieldKeyKind(mode, fieldKinds);

  // 7. Metadata cross-checks (optional).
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

  // 8. EEK shape and wrapping kind (after field metadata cross-checks).
  const eekShape =
    mode === 'per-tenant'
      ? undefined
      : parseEekShape(object.eek, 'envelope.eek');
  validateEekWrappingKind(mode, eekShape?.eek, eekShape?.wrappingKind);

  // 9. Version strings and base64 canonicality.
  validateVersions(eekShape?.eek, fieldKeys);

  return {
    format: ENVELOPE_FORMAT,
    mode,
    ...(tenant !== undefined ? { tenant } : {}),
    ...(eekShape !== undefined ? { eek: eekShape.eek } : {}),
    fields,
  };
}
