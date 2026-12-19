/**
 * Typed key references (spec §5.3–5.5, contract A.4).
 *
 * MEK, TEK and EEK identities deliberately use separate types: a flattened
 * `keyId`/`keyVersion` pair MUST NOT exist anywhere (spec §5.6), so a reference
 * can never be silently reused for another key level.
 */

/** Stable, non-secret provider identifier shape (ENC-ID-01). */
export const ENCRYPTION_PROVIDER_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Positive decimal key version as carried in envelopes and provider calls. */
export const ENCRYPTION_KEY_VERSION_PATTERN = /^[1-9][0-9]*$/;

/** True when the value is a valid stable provider ID. */
export function isValidProviderId(value: unknown): value is string {
  return (
    typeof value === 'string' && ENCRYPTION_PROVIDER_ID_PATTERN.test(value)
  );
}

/** True when the value is a positive decimal key version. */
export function isValidKeyVersion(value: unknown): value is string {
  return (
    typeof value === 'string' && ENCRYPTION_KEY_VERSION_PATTERN.test(value)
  );
}

/** Reference to an external master key version used for a wrap. */
export interface YdbMasterKeyReference {
  /** Provider used for MEK wrap/unwrap. */
  providerId: string;
  /** Opaque external MEK identity; the ORM never parses it. */
  mekId: string;
  /** Opaque actual MEK version returned by wrap. */
  mekVersion: string;
}

/** Reference to one version of a tenant key family. */
export interface YdbTenantKeyReference {
  /** Data provider/key format associated with the TEK material. */
  providerId: string;
  tenantName: string;
  /** Canonical complete typed tenant PK tuple (`pk:v1`). */
  tenantPrimaryKeyValue: string;
  /** Stable random identifier of one tenant key family. */
  tekId: string;
  /** Decimal representation of the positive TEK version. */
  tekVersion: string;
}

/** Reference to one version of an entity (row) key family. */
export interface YdbEntityKeyReference {
  providerId: string;
  entityName: string;
  tableName: string;
  /** Canonical complete physical entity PK tuple (`pk:v1`). */
  primaryKeyValue: string;
  /** Stable random identifier of this row's EEK family. */
  eekId: string;
  /** Decimal representation of the positive EEK version. */
  eekVersion: string;
}
