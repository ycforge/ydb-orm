import { canonicalJson, type CanonicalJsonValue } from './canonical-json.js';
import { ENVELOPE_FORMAT } from './types.js';
import type {
  YdbMasterKeyReference,
  YdbTenantKeyReference,
} from './references.js';

/**
 * Canonical authenticated bindings (contract D.4).
 *
 * Every binding is a sequence of length-prefixed components:
 * `u32be(utf8ByteLength) || utf8(component)`. The first component is always the
 * version tag. The result is a binary string (one char per byte, latin1) — an
 * opaque value handed unchanged to providers, which must bind the exact same
 * bytes on decrypt/unwrap.
 */
export const ENCRYPTION_BINDING_VERSION = 'ydb-orm:enc:v1';

/** Field-binding key reference: exact TEK or EEK generation. */
export type YdbFieldBindingKey =
  | { kind: 'tek'; tekId: string; tekVersion: string }
  | { kind: 'eek'; eekId: string; eekVersion: string };

/** Input of `encodeFieldBinding`. */
export interface YdbFieldBindingInput {
  format: typeof ENVELOPE_FORMAT;
  mode: 'full' | 'per-tenant' | 'per-entity';
  entityName: string;
  tableName: string;
  primaryKeyValue: string;
  fieldName: string;
  providerId: string;
  key: YdbFieldBindingKey;
  tenant?: { name: string; primaryKeyValue: string };
  /** Supplementary user AAD only; mandatory components are never overridable. */
  supplementaryAad?: string;
}

/** Input of `encodeTekWrapBinding`. */
export interface YdbTekWrapBindingInput {
  keyspaceName: string;
  tenantPrimaryKeyValue: string;
  tekId: string;
  tekVersion: string;
  dataProviderId: string;
  keyFormatId: string;
}

/** Parent of a wrapped EEK. */
export type YdbEekWrapParent =
  | { kind: 'tek'; reference: YdbTenantKeyReference }
  | { kind: 'mek'; reference: YdbMasterKeyReference };

/** Input of `encodeEekWrapBinding`. */
export interface YdbEekWrapBindingInput {
  tableName: string;
  entityName: string;
  primaryKeyValue: string;
  eekId: string;
  eekVersion: string;
  parent: YdbEekWrapParent;
  tenant?: { name: string; primaryKeyValue: string };
  dataProviderId: string;
  keyFormatId: string;
}

/** Length-prefixed binary encoding of the component sequence. */
export function encodeBindingComponents(components: readonly string[]): string {
  const chunks: Buffer[] = [];
  for (const component of components) {
    const bytes = Buffer.from(component, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length, 0);
    chunks.push(length, bytes);
  }
  return Buffer.concat(chunks).toString('latin1');
}

/** Canonical JSON of the EEK parent reference (D.4). */
export function encodeEekParentReference(parent: YdbEekWrapParent): string {
  if (parent.kind === 'tek') {
    const reference = parent.reference;
    return canonicalJson({
      kind: 'tek',
      providerId: reference.providerId,
      tekId: reference.tekId,
      tekVersion: reference.tekVersion,
      tenantName: reference.tenantName,
      tenantPrimaryKeyValue: reference.tenantPrimaryKeyValue,
    } satisfies Record<string, CanonicalJsonValue>);
  }
  const reference = parent.reference;
  return canonicalJson({
    kind: 'mek',
    providerId: reference.providerId,
    mekId: reference.mekId,
    mekVersion: reference.mekVersion,
  } satisfies Record<string, CanonicalJsonValue>);
}

/** Encodes the mandatory field binding (components 1–14, fixed order). */
export function encodeFieldBinding(input: YdbFieldBindingInput): string {
  const keyId = input.key.kind === 'tek' ? input.key.tekId : input.key.eekId;
  const keyVersion =
    input.key.kind === 'tek' ? input.key.tekVersion : input.key.eekVersion;
  return encodeBindingComponents([
    ENCRYPTION_BINDING_VERSION,
    input.format,
    input.mode,
    input.entityName,
    input.tableName,
    input.primaryKeyValue,
    input.fieldName,
    input.providerId,
    input.key.kind,
    keyId,
    keyVersion,
    input.tenant?.name ?? '',
    input.tenant?.primaryKeyValue ?? '',
    input.supplementaryAad ?? '',
  ]);
}

/** Encodes the TEK wrap binding (spec §10.3, contract D.4). */
export function encodeTekWrapBinding(input: YdbTekWrapBindingInput): string {
  return encodeBindingComponents([
    ENCRYPTION_BINDING_VERSION,
    'tek',
    ENVELOPE_FORMAT,
    input.keyspaceName,
    input.tenantPrimaryKeyValue,
    input.tekId,
    input.tekVersion,
    input.dataProviderId,
    input.keyFormatId,
  ]);
}

/** Encodes the EEK wrap binding (spec §10.3, contract D.4). */
export function encodeEekWrapBinding(input: YdbEekWrapBindingInput): string {
  return encodeBindingComponents([
    ENCRYPTION_BINDING_VERSION,
    'eek',
    ENVELOPE_FORMAT,
    input.tableName,
    input.entityName,
    input.primaryKeyValue,
    input.eekId,
    input.eekVersion,
    encodeEekParentReference(input.parent),
    input.tenant?.name ?? '',
    input.tenant?.primaryKeyValue ?? '',
    input.dataProviderId,
    input.keyFormatId,
  ]);
}
