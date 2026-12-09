import type {
  YdbMasterKeyReference,
  YdbTenantKeyReference,
} from './references.js';

/** Envelope format identifier written into `_ydb_envelope` (spec §9.3). */
export type YdbEnvelopeFormat = 'ydb-orm.envelope/v1';

/** The only envelope format of the initial release. */
export const ENVELOPE_FORMAT: YdbEnvelopeFormat = 'ydb-orm.envelope/v1';

/** Tenant binding stored in a row envelope. */
export interface YdbEnvelopeTenant {
  name: string;
  primaryKeyValue: string;
}

/** Per-field key reference for `per-tenant` rows. */
export interface YdbEnvelopeFieldKeyTek {
  kind: 'tek';
  reference: YdbTenantKeyReference;
}

/** Per-field key reference for `full` and `per-entity` rows. */
export interface YdbEnvelopeFieldKeyEek {
  kind: 'eek';
  eekId: string;
  eekVersion: string;
}

/** Exact direct data-key reference of one encrypted field. */
export type YdbEnvelopeFieldKey =
  YdbEnvelopeFieldKeyTek | YdbEnvelopeFieldKeyEek;

/** One encrypted field entry of the row envelope. */
export interface YdbEnvelopeFieldEntry {
  providerId: string;
  algorithmId?: string;
  key: YdbEnvelopeFieldKey;
}

/** Parent that wrapped the EEK: a TEK (`full`) or the MEK (`per-entity`). */
export type YdbEnvelopeEekWrapping =
  | { kind: 'tek'; reference: YdbTenantKeyReference; algorithmId?: string }
  | { kind: 'mek'; reference: YdbMasterKeyReference; algorithmId?: string };

/** EEK entry of the row envelope. */
export interface YdbEnvelopeEek {
  id: string;
  version: string;
  keyFormatId: string;
  /** Standard padded base64 of the wrapped EEK bytes. */
  wrappedKey: string;
  wrapping: YdbEnvelopeEekWrapping;
}

/**
 * Row envelope (spec §9.3, contract A.13).
 *
 * Shape per mode: `full` — tenant + eek(wrapping.kind='tek') and fields use
 * `kind:'eek'`; `per-tenant` — tenant, no eek, fields use `kind:'tek'`;
 * `per-entity` — no tenant, eek(wrapping.kind='mek') and fields use
 * `kind:'eek'`.
 */
export interface YdbEnvelopeV1 {
  format: YdbEnvelopeFormat;
  mode: 'full' | 'per-tenant' | 'per-entity';
  /** Absent for per-entity. */
  tenant?: YdbEnvelopeTenant;
  /** Absent for per-tenant. */
  eek?: YdbEnvelopeEek;
  /** Key = encrypted property name. */
  fields: Record<string, YdbEnvelopeFieldEntry>;
}
